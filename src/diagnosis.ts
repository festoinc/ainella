import { createHash } from "node:crypto";
import { activity, env, get, profileContext, repoMode, status } from "./core.ts";
import { listCredentials } from "./credentials.ts";
import { review } from "./recovery.ts";
import { search } from "./core.ts";

// A failed step is handed to the resolver as one secret-safe envelope. It carries
// everything needed to classify the cause without exposing credential values:
// the job record, the tail of its events, the network summaries, the pending
// files and previews, the project configuration and the credential field names.
export const outcomes = ["failed", "blocked", "inconclusive"] as const;

function tail<T>(list: T[], size: number) {
  return list.slice(-size);
}

function normalize(message: string) {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\b\d{6,}\b/g, "<num>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|seconds?|s)\b/gi, "<duration>")
    .replace(/:\d+:\d+/g, ":<loc>")
    .replace(/https?:\/\/[^\s]+/gi, (url) =>
      URL.canParse(url) ? new URL(url).origin : "<url>",
    )
    .slice(0, 400);
}

export async function diagnose(id: string) {
  const job = get("job:" + id);
  if (!job) throw Error("Unknown job. Check job_list.");
  const events = tail(
    activity(id).map((e: any) => ({
      seq: e.seq,
      time: e.time,
      kind: e.detail?.kind,
      category: e.detail?.category,
      message: String(e.message).slice(0, 600),
    })),
    40,
  );
  const problem = job.problem ?? null;
  const result = job.output?.result ?? null;
  const error = String(job.error ?? job.output?.error ?? "");
  const context = {
    revision: (await status())?.head ?? null,
    repoMode,
    autoCommit: env.AINELLA_AUTO_COMMIT,
    project: get("project") ?? null,
    environment: job.args?.environment ?? null,
    credentialProfile: job.args?.credentialProfile ?? null,
    credentials: (await listCredentials()).profiles.map((p) => ({
      name: p.name,
      configured: p.configured,
      fields: p.fields,
    })),
    scenarios: search()
      .filter((s) => !job.args?.id || s.id === job.args.id)
      .map((s) => ({
        id: s.id,
        title: s.title,
        feature: s.feature,
        mode: s.mode,
        surface: s.surface,
        path: s.path,
        implementation: s.implementation?.file ?? null,
        steps: s.steps,
        authentication: s.authentication ?? null,
      })),
  };
  // Previews only exist for the job that owns the pending files.
  const changes = get("pending")?.id === id ? review(id) : null;
  const envelope = {
    job: {
      id,
      tool: job.tool,
      status: job.status,
      result,
      problem,
      error: error.slice(0, 4000),
      args: {
        objective: job.args?.objective,
        id: job.args?.id,
        environment: job.args?.environment,
        credentialProfile: job.args?.credentialProfile,
      },
      time: job.time,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
    },
    events,
    network: tail(job.network ?? [], 6),
    changes: {
      pendingPaths: (changes as any)?.pendingPaths ?? [],
      savedIds: (changes as any)?.savedIds ?? [],
      previews: (changes as any)?.previews ?? [],
      actions: (changes as any)?.actions ?? [],
    },
    context,
  };
  // Same failure shape across users and runs shares one fingerprint, which keeps
  // filed issues deduplicated.
  // A TypeScript failure has many wrappers (attempt limit, execution, run). Key it
  // on the compiler diagnostic itself so the same broken file is one issue.
  const tsError = error.match(/error TS\d+:\s*([^\n]{0,80})/);
  const cause = tsError
    ? "typescript:" + tsError[0]
    : normalize(error);
  const fingerprint = createHash("sha256")
    .update(
      [
        job.tool,
        tsError ? "TYPESCRIPT" : (problem?.code ?? ""),
        result ?? "",
        job.status,
        cause,
        tsError ? "" : (problem?.phase ?? ""),
      ].join("|"),
    )
    .digest("hex")
    .slice(0, 16);
  return profileContext.run(profileContext.getStore() ?? {}, () => ({
    fingerprint,
    classification: classify({ tool: job.tool, outcome: result ?? job.status, problem, error }),
    envelope,
  }));
}

export function classify(input: {
  tool: string;
  outcome: string;
  problem?: { code?: string } | null;
  error: string;
}) {
  const code = input.problem?.code ?? "";
  if (/verification challenge is not visible/i.test(input.error))
    return {
      owner: "internal",
      hint: "The interactive guard could not see the challenge; wait or inspect before entering the code.",
    };
  if (/architecture review/i.test(input.error))
    return {
      owner: "internal",
      hint: "The internal architect could not resolve an architectural finding; review the generator rules.",
    };
  if (code === "SETUP_REQUIRED")
    return {
      owner: "setup",
      hint: "Run setup_project with environments, policies, roles and features.",
    };
  // Provider/tooling and input-contract failures are Ainella's own defects: the
  // engine must recover or the tool must accept the documented combinations.
  if (
    /no (?:edit )?tool call|toolchoice|did not contain a call|did not supply a valid edit/i.test(
      input.error,
    )
  )
    return {
      owner: "internal",
      hint: "The model returned no required tool call. Retry once, then report a structured problem.",
    };
  if (/use an objective or explicit edits|not both|priority|both set/i.test(input.error))
    return {
      owner: "internal",
      hint: "The tool rejected a documented argument combination; accepting it or naming the field to drop is the fix.",
    };
  if (["PENDING_CHANGES", "REPEATED_FAILURE", "ATTEMPT_LIMIT"].includes(code))
    return {
      owner: "internal",
      hint: "Recoverable within the run: resume, review or simplify the change.",
    };
  if (code === "NETWORK_POLICY_BLOCKED")
    return { owner: "setup", hint: "Approve the origin/method for this environment." };
  if (code === "INVESTIGATION_REQUIRED" || code === "PLANNING_PATH_FORBIDDEN")
    return { owner: "internal", hint: "Investigate first, then save the scenario." };
  // Only an explicit credential/verification problem is project data. A bare
  // word such as "Password field" in a spec error must not hide an internal fault.
  if (
    /selected credential profile|credential profile not found|credentials\.yaml|static otp|missing qa_|login rejected|invalid email or password|incorrect password|unapproved (?:login|authentication) dependency|sessioncheck/i.test(
      input.error,
    )
  )
    return {
      owner: "setup",
      hint: "Check the credentials.yaml profile, its fields and the verification code.",
    };
  if (/\b(?:50[0-9]|5xx)\b|internal server error|unhandled (?:error|exception)|stack trace/i.test(input.error))
    return {
      owner: "target",
      hint: "The application returned a server-side failure. File a ticket against the application.",
    };
  if (/invalid selector|strict mode|not visible|timed? ?out|expect\(|toHave|locator/i.test(input.error))
    return { owner: "internal", hint: "Generated assertion or locator needs a correction." };
  return { owner: "unknown", hint: "Resolver must inspect the envelope and the live app." };
}
