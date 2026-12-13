import { ActionError, issue, explain } from "./issues.ts";
import { jobProgress } from "./progress.ts";
import {
  pending,
  review,
  details,
  takeOver,
  discardPending,
  commitPending,
} from "./recovery.ts";
import { configureEnvironments, policySummary } from "./network.ts";
import { editTarget, deleteTarget, target } from "./maintenance.ts";
import { managerInstructions, delegationDescriptions } from "./instructions.ts";
import { listCredentials } from "./credentials.ts";
import { diagnose } from "./diagnosis.ts";
import { resolveFailure, reportArchitecture } from "./resolver.ts";
import Fastify from "fastify";
import assets from "@fastify/static";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { stringify, parse } from "yaml";
import * as c from "./core.ts";
import { agent } from "./agent.ts";
const { get, put, list, env, log, clean } = c;
const token = env.AINELLA_ACCESS_TOKEN;
if (!token) throw Error("Set AINELLA_ACCESS_TOKEN");
export const app = Fastify();
const jobs = () => list("job:");
const events = () =>
  c.db.prepare("select * from events order by seq desc limit 100").all();
function jobStatus(j: any) {
  if (!j) throw Error("Unknown job. Stop polling and check job_list.");
  const shouldPoll = ["running", "queued"].includes(j.status);
  const p = pending();
  if (
    p &&
    p.id === j.id &&
    ["failed", "cancelled", "interrupted"].includes(j.status)
  ) {
    return {
      ...j,
      ...details(p),
      shouldPoll: false,
      requiresReview: true,
      nextAction:
        "STOP POLLING. Review pending files and ask whether to resume or commit eligible scenarios locally.",
      nextCall: { tool: "repository_diff", arguments: { id: j.id } },
    };
  }
  const waiting = j.status === "waiting_for_input";
  return {
    status: j.status,
    shouldPoll,
    ...(waiting
      ? {
          requiresInput: true,
          question: j.output.question,
          nextAction:
            "STOP POLLING. Ask the user this question now. Call job_resume with this id and their answer, then follow the new jobId.",
        }
      : shouldPoll
        ? { nextAction: "Poll job_status after 5 seconds", pollAfterMs: 5000 }
        : {
            nextAction: j.resumedJobId
              ? "Stop polling this job. Follow resumedJobId."
              : j.problem
                ? "STOP POLLING. " + j.problem.nextAction
                : "Stop polling and report the outcome.",
          }),
    ...j,
  };
}
const save = (j: any, timeout = false) => {
  put(
    "job:" + j.id,
    JSON.parse(
      JSON.stringify(j, (_, v) => (typeof v === "string" ? clean(v) : v)),
    ),
  );
  log(j.id, j.status, { kind: "status" });
  jobProgress(j, timeout);
};
for (const j of jobs())
  if (["queued", "running"].includes(j.status))
    save({ ...j, status: "interrupted" });
let tail = Promise.resolve();
const controllers = new Map<string, AbortController>();
function enqueue(tool: string, args: any) {
  const j: any = {
    id: randomUUID(),
    tool,
    args,
    status: "queued",
    time: new Date().toISOString(),
  };
  if (args.ownerId) takeOver(args.ownerId, j.id);
  const ctrl = new AbortController();
  controllers.set(j.id, ctrl);
  save(j);
  tail = tail.then(async () => {
    const signal = AbortSignal.any([
      ctrl.signal,
      AbortSignal.timeout(+(env.AINELLA_JOB_TIMEOUT_SECONDS || 1800) * 1000),
    ]);
    try {
      signal.throwIfAborted();
      j.status = "running";
      j.startedAt = new Date().toISOString();
      save(j);

      if (!tool.startsWith("repository_"))
        put("objective", args.objective || tool);
      j.output = await perform(tool, args, j, signal);
      // A failed plan or implementation is a failed job even when it never wrote
      // a file, so nothing is pending to review. test_run keeps its result: a
      // failing test is the product outcome, not a failed job.
      const failedChange =
        ["test_planning", "test_implementation", "test_fix_update"].includes(
          tool,
        ) && j.output?.result === "failed";
      j.status = j.output?.question
        ? "waiting_for_input"
        : failedChange
          ? "failed"
          : "completed";
      if (
        j.output?.error &&
        ["blocked", "failed"].includes(j.output.result) &&
        (failedChange || pending()?.id === j.id)
      ) {
        j.status = "failed";
        j.error = j.output.error;
      }
    } catch (e) {
      if (!signal.aborted && e instanceof ActionError) {
        j.problem = issue(e.code, tool);
        log(j.id, explain(j.problem), { kind: "error", ...j.problem });
      }
      j.error = j.problem ? explain(j.problem) : String(e);
      j.status = signal.aborted ? "cancelled" : "failed";
    } finally {
      const p = pending();
      if (p && p.id === j.id) j.changes = details(p);
      else if (get("writes:" + j.id))
        j.changes = { ...get("writes:" + j.id), pendingPaths: [] };
      j.endedAt = new Date().toISOString();
      controllers.delete(j.id);
      save(j, signal.aborted && signal.reason?.name === "TimeoutError");
      // A failed step is reported by Ainella itself: the resolver classifies it
      // and files a GitHub issue or Jira ticket, deduplicated by fingerprint.
      // A report never changes the job outcome.
      if (
        j.status === "failed" ||
        ["failed", "blocked"].includes(j.output?.result)
      )
        // Never block the job queue on reporting: the report is attached when it
        // arrives and the job outcome is already final.
        void resolveFailure(j.id).then((report) => {
          if (!report) return;
          j.report = report;
          save(j);
        });
    }
  });
  return { jobId: j.id, status: "queued", shouldPoll: true, pollAfterMs: 5000 };
}
function coverage() {
  const scenarios = c.search();
  const features = get("project")?.features;
  return {
    gaps: scenarios
      .filter(
        (x) =>
          x.mode === "automated" &&
          (!x.implementation ||
            !get("inventory", []).includes(x.implementation.file)),
      )
      .map((x) => x.id),
    missingFeatures: (Array.isArray(features) ? features : [])
      .filter((f: unknown): f is string => typeof f === "string")
      .filter((f) => !scenarios.some((x) => x.feature === f)),
  };
}
async function perform(tool: string, a: any, j: any, signal: AbortSignal) {
  if (
    c.repoMode === "remote" &&
    !a.resuming &&
    get("url") &&
    ([
      "test_planning",
      "test_implementation",
      "test_fix_update",
      "test_edit",
      "test_delete",
    ].includes(tool) ||
      (tool === "setup_project" &&
        !get("files", []).length &&
        !get("draftBranch")))
  )
    await c.sync();
  switch (tool) {
    case "test_edit":
      return editTarget(a, j.id, signal);
    case "test_delete":
      return deleteTarget(a, signal);
    case "setup_repository": {
      const inventory = await c.setup(a.url, a.base);
      try {
        put("project", parse(c.read(".ainella/project.yaml")));
      } catch {}
      return inventory;
    }
    case "setup_project": {
      const p = { ...get("project", {}), ...get("draft", {}), ...a.config };
      if (
        /"(password|token|secret|apiKey|authorization|cookie)"\s*:/i.test(
          JSON.stringify(p),
        )
      )
        throw Error("Use credential references only");
      put("draft", p);
      const missing = [
        "name",
        "description",
        "environments",
        "policies",
        "roles",
      ].filter((k) => !p[k]);
      if (missing.length)
        return {
          question:
            "Provide " +
            missing.join(", ") +
            " via setup_project. Use approved environments keyed by name with webUrl or apiUrl, roles with credentialsRef set to a credentials.yaml profile name.",
        };
      // features feeds coverage reporting, so a string or object here would
      // surface later as a raw TypeError. Correct it at the boundary instead.
      if (
        p.features !== undefined &&
        (!Array.isArray(p.features) ||
          p.features.some(
            (f: unknown) => typeof f !== "string" || !f.trim(),
          ))
      )
        return {
          question:
            'features must be a list of non-blank feature names, for example ["authentication", "reservations"]. Send the full config again with features corrected.',
        };
      if (Array.isArray(p.features))
        p.features = [
          ...new Set<string>(p.features.map((f: string) => f.trim())),
        ];
      p.environments = configureEnvironments(
        p.environments,
        get("project")?.environments,
      );
      if (!get("draftBranch")) {
        if (!get("files", []).length) await c.branch();
        put("draftBranch", true);
      }
      if (pending()) throw new ActionError("PENDING_CHANGES");
      c.write(".ainella/project.yaml", stringify(p));
      put("files", [
        ...new Set([...get("files", []), ".ainella/project.yaml"]),
      ]);
      put("project", p);
      if (c.auto()) await c.commit();
      put("draftBranch", false);
      put("draft", {});
      return {
        networkPolicies: policySummary(p.environments),
        inventory: await c.index(),
        ...coverage(),
      };
    }
    case "project_analyze":
      return { inventory: await c.index(), ...coverage() };
    case "repository_sync":
      return c.sync();
    case "repository_commit": {
      const p = pending();
      if (p && get("job:" + p.id)?.status !== "completed")
        throw Error(
          "Use repository_diff with job id " + p.id + " before recovery",
        );
      return p ? commitPending(p.id, signal) : c.commit();
    }
    case "repository_push":
      return c.push(a.confirm);
    default:
      return agent(j, signal);
  }
}
const str = z.string().min(1),
  task = {
    credentialProfile: str
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional()
      .describe("Account name from credentials_list. Never supply passwords."),
    objective: str.describe(
      "Provide the user goal and known constraints. Leave discovery and technical steps to Ainella.",
    ),
    environment: str.optional(),
  },
  test = { ...task, id: str };
const schemas: Record<string, any> = {
  setup_repository: {
    url: c.repoMode === "remote" ? str : str.optional(),
    base: str.optional(),
  },
  setup_project: {
    config: z
      .record(z.string(), z.unknown())
      .describe(
        "Partial non-secret name, description, environments keyed by name with webUrl/apiUrl, optional sessionCheck (approved GET path returning authenticated boolean) and networkPolicy (allow-all by default for new environments, restricted for manual exploration with allowedMethods), roles with credentialsRef set to a credentials.yaml profile name from credentials_list, policies, features",
      ),
  },
  credentials_list: {},
  project_analyze: {},
  project_status: {},
  project_settings: { autoCommit: z.boolean() },
  test_planning: task,
  test_implementation: test,
  test_edit: {
    ...test,
    target,
    objective: task.objective.optional(),
    changes: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        "Explicit top-level YAML fields; null removes a field. Omit when using objective.",
      ),
    testSource: str
      .optional()
      .describe(
        "Explicit replacement for just one test declaration. Omit when using objective.",
      ),
  },
  test_delete: {
    id: str,
    target,
    confirm: str
      .optional()
      .describe(
        "Omit to preview. After user approval repeat with the same id, target and returned token.",
      ),
  },
  test_fix_update: test,
  test_run: test,
  test_list: { query: str.optional() },
  test_get: { id: str },
  test_report: {},
  coverage_analyze: task,
  repository_status: {},
  repository_sync: {},
  repository_diff: { id: str.optional() },
  job_recover: {
    id: str,
    action: z.enum(["resume", "commit", "discard"]),
    confirm: str,
  },
  job_diagnose: {
    id: str.describe(
      "Job id to package for the internal resolver. Returns a secret-safe failure envelope.",
    ),
  },
  report_architecture: {
    verdict: z.enum(["PASS", "FAIL"]),
    summary: str.optional(),
    categories: z
      .array(str)
      .optional()
      .describe(
        "Stable slugs such as duplication, missing-shared-helper, no-page-object, wrong-location, naming, determinism, evidence, dead-env-coupling, hardcoded-literal.",
      ),
    findings: z
      .array(
        z.object({
          category: str.optional(),
          location: str.optional(),
          detail: str.optional(),
          recommendation: str.optional(),
        }),
      )
      .optional(),
    reviewPath: str.optional(),
  },
  repository_commit: {},
  repository_push: {
    confirm: str
      .optional()
      .describe(
        "Omit for preview. Supply returned token only after explicit user approval.",
      ),
  },
  job_status: { id: str },
  job_list: {},
  job_cancel: { id: str },
  job_resume: {
    id: str,
    answer: str,
    credentialProfile: task.credentialProfile,
  },
};
async function invoke(name: string, a: any) {
  switch (name) {
    case "credentials_list":
      return listCredentials();
    case "job_status":
      return jobStatus(get("job:" + a.id));
    case "job_list":
      return jobs().map(jobStatus);
    case "job_diagnose":
      return diagnose(a.id);
    case "report_architecture":
      return reportArchitecture(a);
    case "job_cancel":
      controllers.get(a.id)?.abort();
      return { requested: controllers.has(a.id) };
    case "job_recover": {
      const j = get("job:" + a.id);
      if (!j || !["failed", "cancelled", "interrupted"].includes(j.status))
        throw Error("Job is not awaiting recovery");
      if (controllers.size) throw Error("Wait for active jobs before recovery");
      const result = review(j.id);
      if (
        !("actions" in result) ||
        !result.actions.some(
          (x) =>
            x.arguments.action === a.action &&
            x.arguments.confirm === a.confirm,
        )
      )
        throw Error(
          "Review changed or action unavailable. Call repository_diff again with this job id.",
        );
      const p = pending()!;
      if (a.action === "discard") {
        const changes = discardPending(j.id, AbortSignal.timeout(10000));
        save({ ...j, status: "discarded" });
        return {
          shouldPoll: false,
          status: "discarded",
          repository: await c.status(),
          discarded: changes.pendingPaths,
        };
      }
      if (a.action === "commit") {
        const ctrl = new AbortController();
        controllers.set(j.id, ctrl);
        const work = tail
          .then(async () => {
            await c.index();
            const current = review(j.id);
            if (
              !("actions" in current) ||
              !current.actions.some(
                (x) =>
                  x.arguments.action === "commit" &&
                  x.arguments.confirm === a.confirm,
              )
            )
              throw Error("Review changed. Call repository_diff again.");
            const repository = await commitPending(j.id, ctrl.signal, true);
            save({
              ...j,
              status: "recovered",
              recoveryCommit: repository?.head,
            });
            return {
              shouldPoll: false,
              status: "recovered",
              repository,
              savedIds: details(p).savedIds,
            };
          })
          .finally(() => controllers.delete(j.id));
        tail = work.then(
          () => {},
          () => {},
        );
        return work;
      }
      const next = enqueue(j.tool, {
        ...j.args,
        resuming: true,
        ownerId: j.id,
        sessionId: j.args.sessionId ?? j.id,
        prior: {
          written: true,
          savedIds: details(p).savedIds,
          specPath: p.changes.find((x) => x.path.endsWith(".spec.ts"))?.path,
          pendingPaths: details(p).pendingPaths,
        },
      });
      save({ ...j, status: "resumed", resumedJobId: next.jobId });
      return next;
    }
    case "job_resume": {
      const j = get("job:" + a.id);
      if (j?.status !== "waiting_for_input") throw Error("Not waiting");
      const next = enqueue(j.tool, {
        ...j.args,
        ...(a.credentialProfile
          ? { credentialProfile: a.credentialProfile }
          : {}),
        resuming: true,
        ownerId: pending()?.id === j.id ? j.id : undefined,
        sessionId: j.args.sessionId ?? j.id,
        ...(j.tool === "setup_project"
          ? { config: JSON.parse(a.answer) }
          : { answer: a.answer, prior: j.output }),
      });
      save({ ...j, status: "resumed", resumedJobId: next.jobId });
      return next;
    }
    case "test_list":
      return c.search(a.query);
    case "test_get":
      return {
        scenario: c.search().find((x) => x.id === a.id),
        jobs: jobs().filter((j) => j.args.id === a.id),
      };
    case "test_report":
      return jobs().filter((j) => j.tool === "test_run");
    case "project_settings":
      put("auto", a.autoCommit);
      return a;
    case "project_status":
      return {
        project: get("project"),
        networkPolicies: policySummary(get("project")?.environments),
        repoMode: c.repoMode,
        autoCommit: c.auto(),
        repository: await c.status(),
        ...coverage(),
      };
    case "repository_status":
      return c.status();
    case "repository_diff":
      return review(a.id);
    default:
      return enqueue(name, a);
  }
}
app.addHook("onRequest", async (req, res) => {
  if (req.url.startsWith("/api") || req.url.startsWith("/mcp")) {
    if (req.headers.authorization !== "Bearer " + token)
      return res.code(401).send();
  }
});
app.get("/health", async () => ({ ok: true }));
app.get("/api/v1/credentials", async (_, res) => {
  res.header("Cache-Control", "no-store");
  try {
    return await listCredentials();
  } catch {
    return res
      .code(500)
      .send({ error: "Credentials file is unreadable or invalid" });
  }
});
app.get("/api/v1/state", async () => ({
  jobs: jobs(),
  events: events(),
  scenarios: c.search(),
  ...(await invoke("project_status", {})),
}));
app.get("/api/v1/activity/:id", async (req: any, res) => {
  const id = req.params.id;
  if (!/^[a-f0-9-]{36}$/.test(id)) return res.code(404).send();
  res.header("Cache-Control", "no-store");
  return {
    events: c.activity(id),
    legacy: existsSync(resolve(c.data, id + ".png")),
  };
});
app.get("/api/v1/:id.png", async (req: any, res) => {
  res.header("Cache-Control", "no-store");
  if (!/^[a-f0-9-]{36}(?:-[a-f0-9-]{36})?$/.test(req.params.id))
    return res.code(404).send();
  return res.sendFile(req.params.id + ".png", c.data);
});
app.get("/api/v1/events", (req, res) => {
  res.hijack();
  res.raw.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
  });
  const timer = setInterval(
    () =>
      res.raw.write("data: " + JSON.stringify(events()[0]?.seq || 0) + "\n\n"),
    2000,
  );
  res.raw.on("close", () => clearInterval(timer));
});
app.post("/mcp", async (req, res) => {
  const server = new McpServer(
    { name: "ainella", version: "1.0.0" },
    { instructions: managerInstructions },
  );
  server.registerTool(
    "how_to_work_with_this_mcp",
    {
      description:
        "Read first. You are the manager. Delegate all discovery and QA work to Ainella. Returns static instructions without starting a job.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => ({ content: [{ type: "text", text: managerInstructions }] }),
  );
  for (const [name, inputSchema] of Object.entries(schemas))
    server.registerTool(
      name,
      {
        description:
          name === "job_status"
            ? "Poll only while shouldPoll is true. On waiting_for_input STOP POLLING immediately, ask the user the question and use job_resume after they reply."
            : name === "job_resume"
              ? "Resume a paused job with the user’s answer. Track only the new jobId."
              : name === "report_architecture"
                ? "File or deduplicate the cycle architectural review as a GitHub issue in the Ainella repository. A PASS files nothing."
              : name === "job_diagnose"
                ? "Package a failed, blocked or inconclusive job for the internal resolver: job record, event tail, network summaries, pending previews, project and credential field names, plus a fingerprint for issue dedupe. No secret values."
              : name === "credentials_list"
                ? "List all demo profile and field names, configuration status and field support from credentials.yaml. No secrets or arguments required."
                : (delegationDescriptions[name] ??
                    name.replaceAll("_", " ") + ".") +
                  " Poll job_status only while shouldPoll is true. Never send secrets.",
        ...(name === "test_delete"
          ? { annotations: { destructiveHint: true, readOnlyHint: false } }
          : name === "repository_diff"
            ? {
                annotations: {
                  readOnlyHint: true,
                  destructiveHint: false,
                  openWorldHint: false,
                },
              }
            : {}),
        inputSchema,
      },
      async (a: any) => {
        try {
          const text = JSON.stringify(await invoke(name, a), (_, v) =>
            typeof v === "string" ? clean(v) : v,
          );
          return {
            ...(name === "job_status"
              ? { structuredContent: JSON.parse(text) }
              : {}),
            content: [
              {
                type: "text" as const,
                text,
              },
            ],
          };
        } catch (e) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: clean(String(e)) }],
          };
        }
      },
    );
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  res.hijack();
  res.raw.on("close", () => void server.close());
  await transport.handleRequest(req.raw, res.raw, req.body);
});
await c.initializeWorkspace();
await app.register(assets, { root: resolve("ui/dist") });
if (!env.VITEST)
  await app.listen({ host: env.HOST || "127.0.0.1", port: 3000 });
