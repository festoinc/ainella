import type { z } from "zod";
import type { scenario } from "../src/core.ts";
export type Scenario = z.infer<typeof scenario>;
export type Job = {
  id: string;
  tool: string;
  time: string;
  status: string;
  args?: { id?: string; objective?: string };
  error?: string;
  output?: {
    result?: string;
    summary?: string;
    error?: string;
    question?: string;
    evidence?: { step: number; quote: string }[];
    total?: number;
  };
};
export type State = {
  jobs: Job[];
  scenarios: Scenario[];
  gaps: string[];
  missingFeatures: string[];
  events: { seq: number }[];
  project?: { name?: string; description?: string };
  repository?: { mode?: string; branch?: string };
  repoMode: string;
  autoCommit: boolean;
  networkPolicies?: unknown;
};
export type Load = (path: string) => Promise<Response>;
export const human = (s: string) =>
  s.replace(/[-_]+/g, " ").replace(/^./, (x) => x.toUpperCase());
export const name = (s: Scenario) => s.displayTitle || s.title || human(s.id);
export const plain = (s: string) =>
  s
    .replace(
      /\{\{?credentials?\.(\w+)\}?\}?/gi,
      (_, field) =>
        "the saved " + (field === "otp" ? "verification code" : field),
    )
    .replace(/\bOTP\b/g, "verification code");
export const result = (j?: Job) =>
  !j
    ? "not_run"
    : j.status === "completed"
      ? j.output?.result || j.status
      : j.status;
export const runs = (d: State) => d.jobs.filter((j) => j.tool === "test_run");
export const historyFor = (d: State, s: Scenario) =>
  runs(d).filter((j) => j.args?.id === s.id);
export const findScenario = (d: State, j: Job) =>
  d.scenarios.find((s) => s.id === j.args?.id);
export const jobDate = (j: Job) =>
  new Date(j.time.includes("T") ? j.time : j.time.replace(" ", "T") + "Z");
export const stamp = (j: Job) => jobDate(j).toLocaleString();
export function readiness(d: State, s: Scenario) {
  if (!d.gaps.includes(s.id)) return human(s.mode);
  return d.jobs.some(
    (j) =>
      j.args?.id === s.id &&
      j.tool === "test_implementation" &&
      ["running", "queued"].includes(j.status),
  )
    ? "Preparing automation"
    : "Needs automation";
}
export function taskName(j: Job) {
  const objective = j.args?.objective;
  if (objective && objective.length <= 80) return objective;
  const labels: Record<string, string> = {
    test_implementation: "Prepare automated test",
    test_run: "Run test",
    test_planning: "Plan test scenarios",
    setup_project: "Set up project",
    test_fix_update: "Update test",
  };
  return (
    (labels[j.tool] || human(j.tool)) +
    (j.args?.id ? " · " + human(j.args.id) : "")
  );
}

export function runSummary(j: Job) {
  const raw = String(
    j.error || j.output?.error || j.output?.question || j.output?.summary || "",
  );
  if (/Supply existing scenario id/.test(raw))
    return "The test could not start because the scenario was not found.";
  if (/No linked test/.test(raw))
    return "The automated test needs to be prepared before this scenario can run.";
  if (/TimeoutError|Timeout \d+ms exceeded/.test(raw))
    return "The test took too long to finish. Review the evidence to see the last recorded action.";
  if (/Credential profile unavailable|Missing QA_/.test(raw))
    return "The sign-in details needed for this test were unavailable.";
  return raw.split("\n")[0].slice(0, 400);
}
