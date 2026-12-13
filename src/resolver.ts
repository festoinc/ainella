import { createHash } from "node:crypto";
import { generateText, tool } from "ai";
import { z } from "zod";
import * as c from "./core.ts";
import { diagnose } from "./diagnosis.ts";
import { model } from "./agent.ts";

// The internal resolver runs when a job ends in a failed, blocked or inconclusive
// state. It packages the failure, decides who owns it and reports it:
//   internal -> GitHub issue in the Ainella repository (deduplicated)
//   target   -> Jira ticket
//   setup    -> no ticket, the failing action is reported instead
// Reporting never changes the job outcome. A failure to report is logged on the
// job so the operator can see that the resolver, not the test, needs attention.

export type Owner = "internal" | "target" | "setup";
export type Report = {
  owner: Owner;
  action: "created" | "commented" | "draft" | "skipped" | "disabled" | "error";
  url?: string;
  key?: string;
  reason?: string;
  fingerprint?: string;
};

const owners = z.enum(["internal", "target", "setup"]);

function env(key: string) {
  return c.env[key]?.trim() || undefined;
}
const token = () => env("AINELLA_GITHUB_TOKEN") || env("GITHUB_TOKEN");
const repo = () => env("AINELLA_ISSUE_REPO") || "festoinc/ainella";
const label = () => env("AINELLA_ISSUE_LABEL") || "auto-resolver";
const api = () => (env("AINELLA_GITHUB_API") || "https://api.github.com").replace(/\/$/, "");

async function github(
  path: string,
  init: { method?: string; body?: unknown } = {},
) {
  const auth = token();
  if (!auth) throw Error("Set AINELLA_GITHUB_TOKEN to file issues");
  const response = await fetch(api() + path, {
    method: init.method ?? "GET",
    headers: {
      authorization: "Bearer " + auth,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "Ainella/1.0.0",
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok)
    throw Error(
      "GitHub " + (init.method ?? "GET") + " " + path + " returned " + response.status,
    );
  return response.json() as Promise<any>;
}

export function composeReport(input: {
  fingerprint: string;
  owner: Owner;
  reason: string;
  envelope: any;
}) {
  const job = input.envelope?.job ?? {};
  const title = [
    "[resolver]",
    job.tool,
    job.problem?.code || job.result || job.status,
    "-",
    String(job.problem?.message || job.error || "no error text")
      .split("\n")[0]
      .slice(0, 110),
  ].join(" ");
  const section = (name: string, value: unknown) => {
    if (value === undefined || value === null || value === "") return "";
    const text =
      typeof value === "string" ? value : "```json\n" + JSON.stringify(value, null, 2) + "\n```";
    return `\n### ${name}\n\n${text}\n`;
  };
  const body = [
    `<!-- resolver-fingerprint: ${input.fingerprint} -->`,
    `Classification: **${input.owner}** — ${input.reason}`,
    `Fingerprint: \`${input.fingerprint}\``,
    section("Job", job),
    section("Event tail", input.envelope?.events),
    section("Network summaries", input.envelope?.network),
    section("Pending changes", input.envelope?.changes),
    section("Project and scenarios", input.envelope?.context),
    "\n---\nFiled automatically by the Ainella internal resolver.",
  ].join("\n");
  return { title, body };
}

export async function fileGithub(input: {
  fingerprint: string;
  title: string;
  body: string;
}): Promise<Report> {
  // Deduplicate without the search index: list the labelled issues and match the
  // fingerprint in the body. The index lags creation and skips HTML comments.
  const issues: any[] = [];
  for (let page = 1; page <= 3; page++) {
    const batch = await github(
      `/repos/${repo()}/issues?state=all&labels=${encodeURIComponent(label())}&per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch) || !batch.length) break;
    issues.push(...batch);
    if (batch.length < 100) break;
  }
  const matches = issues.filter(
    (i) => !i.pull_request && String(i.body || "").includes(input.fingerprint),
  );
  const canonical = matches.find((i) => i.state === "open") ?? matches[0];
  if (canonical) {
    await github(`/repos/${repo()}/issues/${canonical.number}/comments`, {
      method: "POST",
      body: { body: input.body },
    });
    return {
      owner: "internal",
      action: "commented",
      url: canonical.html_url,
      fingerprint: input.fingerprint,
    };
  }
  const created = await github(`/repos/${repo()}/issues`, {
    method: "POST",
    body: { title: input.title, body: input.body, labels: [label()] },
  });
  return {
    owner: "internal",
    action: "created",
    url: created.html_url,
    fingerprint: input.fingerprint,
  };
}

export async function fileJira(input: {
  title: string;
  body: string;
}): Promise<Report> {
  const base = env("JIRA_BASE_URL");
  const email = env("JIRA_EMAIL");
  const auth = env("JIRA_API_TOKEN");
  const project = env("JIRA_PROJECT_KEY");
  if (!base || !email || !auth || !project)
    return {
      owner: "target",
      action: "draft",
      reason: "Set JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN and JIRA_PROJECT_KEY to file tickets.",
    };
  const response = await fetch(base.replace(/\/$/, "") + "/rest/api/3/issue", {
    method: "POST",
    headers: {
      authorization:
        "Basic " + Buffer.from(email + ":" + auth).toString("base64"),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      fields: {
        project: { key: project },
        summary: input.title.slice(0, 240),
        issuetype: { name: env("JIRA_ISSUE_TYPE") || "Bug" },
        description: {
          type: "doc",
          version: 1,
          content: [
            {
              type: "codeBlock",
              attrs: { language: "markdown" },
              content: [{ type: "text", text: input.body.slice(0, 30000) }],
            },
          ],
        },
      },
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok)
    throw Error("Jira returned " + response.status);
  const created: any = await response.json();
  return { owner: "target", action: "created", key: created.key };
}

// Ask the model to own the failure; fall back to the deterministic hint.
async function decide(jobId: string, envelope: any, signal: AbortSignal) {
  const hint = envelope.classification as { owner: string; hint: string };
  if (c.env.AINELLA_RESOLVER === "off") return hint;
  // A confident deterministic owner is already actionable and costs nothing.
  // The model decides only when the heuristics cannot place the failure, or when
  // the operator asks it to review every case with AINELLA_RESOLVER=always.
  if (hint.owner !== "unknown" && c.env.AINELLA_RESOLVER !== "always")
    return hint;
  try {
    const result = await generateText({
      model: model(jobId),
      abortSignal: signal,
      toolChoice: { type: "tool", toolName: "resolve" },
      headers:
        c.env.AI_PROVIDER === "opencode-go"
          ? { "user-agent": "Ainella/1.0.0" }
          : undefined,
      system: `You are the internal resolver of an autonomous QA engine. Decide who owns a failed QA step. internal: Ainella or its generated tests/config are at fault (guard bug, repair loop, missing helper, bad assertion, input contract). target: the application under test is broken (server error, wrong behaviour). setup: project data is wrong (credentials, verification code, unapproved origin, missing profile field) — nobody should file a ticket for it. Judge only from the record; never invent facts.`,
      prompt: c.clean(
        JSON.stringify({
          hint,
          job: envelope.job,
          events: (envelope.events ?? []).slice(-15),
          scenarios: envelope.context?.scenarios,
          project: envelope.context?.project,
        }),
      ),
      tools: {
        resolve: tool({
          description: "Classify the failure",
          inputSchema: z.strictObject({
            owner: owners,
            reason: z.string().describe("One sentence naming the cause"),
          }),
        }),
      },
    });
    const call = result.toolCalls[0];
    if (!call || call.invalid) return hint;
    const input = call.input as { owner: Owner; reason: string };
    return { owner: input.owner, hint: input.reason };
  } catch (e) {
    c.log(jobId, "Resolver classification failed", {
      kind: "error",
      category: "reporting",
      message: String(e).slice(0, 400),
    });
    return hint;
  }
}

export async function resolveFailure(jobId: string): Promise<Report | null> {
  let job = c.get("job:" + jobId);
  if (!job) return null;
  const ownerAlready = job.report as Report | undefined;
  if (ownerAlready) return ownerAlready;
  // A cascade of blocked jobs after one failed implementation is a symptom. Report
  // against the job that owns the pending files so the root cause gets one issue.
  const pendingOwner = c.get("pending")?.id;
  const rootId =
    job.problem?.code === "PENDING_CHANGES" &&
    pendingOwner &&
    pendingOwner !== jobId
      ? pendingOwner
      : jobId;
  const root = c.get("job:" + rootId);
  if (root?.report) {
    job.report = root.report;
    c.put("job:" + jobId, job);
    return root.report as Report;
  }
  if (c.env.AINELLA_ISSUES === "off")
    return { owner: "internal", action: "disabled", reason: "AINELLA_ISSUES=off" };
  const signal = AbortSignal.timeout(20000);
  try {
    const envelope = await diagnose(rootId);
    const decision = await decide(jobId, envelope, signal);
    const owner = owners.parse(decision.owner) as Owner;
    const report = composeReport({
      fingerprint: envelope.fingerprint,
      owner,
      reason: decision.hint,
      envelope: envelope.envelope,
    });
    let result: Report;
    if (owner === "setup")
      result = {
        owner,
        action: "skipped",
        reason: decision.hint,
        fingerprint: envelope.fingerprint,
      };
    else if (owner === "target") result = await fileJira(report);
    else
      result = await fileGithub({
        fingerprint: envelope.fingerprint,
        title: report.title,
        body: report.body,
      });
    c.log(jobId, "Failure reported", {
      kind: "issue",
      ...result,
      ...(rootId !== jobId ? { rootJobId: rootId } : {}),
    });
    if (rootId !== jobId) {
      const owner = c.get("job:" + rootId);
      if (owner) c.put("job:" + rootId, { ...owner, report: result });
    }
    return result;
  } catch (e) {
    const result: Report = {
      owner: "internal",
      action: "error",
      reason: String(e).slice(0, 400),
    };
    c.log(jobId, "Resolver could not report the failure", {
      kind: "error",
      category: "reporting",
      message: result.reason,
    });
    return result;
  }
}

// The cycle-level architect reports through the same channel: the operator sends
// the review, Ainella files and deduplicates the issue. Category slugs key the
// fingerprint, so the same architectural defect comments on the existing issue.
export async function reportArchitecture(input: {
  verdict: string;
  summary?: string;
  categories?: string[];
  findings?: {
    category?: string;
    location?: string;
    detail?: string;
    recommendation?: string;
  }[];
  reviewPath?: string;
}): Promise<Report> {
  const verdict = String(input.verdict || "").toUpperCase();
  if (verdict !== "FAIL")
    return { owner: "internal", action: "skipped", reason: "architecture PASS" };
  const categories = [...new Set((input.categories ?? []).filter((c) => c && c.trim()))]
    .sort();
  if (!categories.length)
    throw Error("Architecture FAIL needs at least one category");
  if (c.env.AINELLA_ISSUES === "off")
    return { owner: "internal", action: "disabled" };
  const fingerprint = createHash("sha256")
    .update(["architecture-review", ...categories].join("|"))
    .digest("hex")
    .slice(0, 16);
  const findings = (input.findings ?? []).map(
    (f) =>
      `- ${f.category ?? "finding"}: ${f.location ?? ""} ${f.detail ?? ""}${f.recommendation ? " — " + f.recommendation : ""}`,
  );
  const title =
    "[resolver] architecture_review ARCHITECTURE_REVIEW - " +
    String(input.summary ?? "Generated tests fail the architectural review").slice(0, 110);
  const body = [
    `<!-- resolver-fingerprint: ${fingerprint} -->`,
    `Classification: **internal** — architectural review of generated tests`,
    `Fingerprint: \`${fingerprint}\``,
    `Categories: ${categories.join(", ")}`,
    input.summary ? `\n${input.summary}\n` : "",
    findings.length ? "\n### Findings\n\n" + findings.join("\n") : "",
    input.reviewPath ? `\nReport: ${input.reviewPath}` : "",
    "\n---\nFiled automatically by the Ainella internal resolver.",
  ].join("\n");
  const report = await fileGithub({ fingerprint, title, body });
  return { ...report, fingerprint };
}
