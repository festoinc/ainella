// Docker receives only fixed vocabulary, server-generated IDs and timing.
// Never serialize a job, Activity detail or exception into this stream.
const tools = new Set([
  "setup_repository",
  "setup_project",
  "project_analyze",
  "coverage_analyze",
  "test_planning",
  "test_implementation",
  "test_fix_update",
  "test_run",
  "test_edit",
  "test_delete",
  "repository_sync",
  "repository_commit",
  "repository_push",
]);
const statuses = new Set([
  "queued",
  "running",
  "completed",
  "waiting_for_input",
  "cancelled",
  "failed",
  "interrupted",
  "resumed",
  "recovered",
]);
const results = new Set(["passed", "failed", "blocked", "inconclusive"]);
const categories = new Set([
  "authentication",
  "credentials",
  "timeout",
  "execution",
  "provider",
  "truncated",
  "no_call",
  "unsupported_tool",
  "invalid_arguments",
  "verification",
]);
const phases = new Map([
  ["browser", "browser"],
  ["read", "inspection"],
  ["navigate", "exploration"],
  ["snapshot", "exploration"],
  ["click", "exploration"],
  ["fill", "exploration"],
  ["api", "exploration"],
  ["write", "editing"],
]);
type Job = {
  id: string;
  tool: string;
  status: string;
  time: string;
  startedAt?: string;
  endedAt?: string;
  output?: { result?: string };
};
type Running = {
  tool: string;
  start: number;
  phase?: string;
  category?: string;
};
const running = new Map<string, Running>();
function emit(
  jobId: string,
  state: Running,
  status: string,
  event: string,
  fields: Record<string, string | number | undefined> = {},
  end = Date.now(),
) {
  console.log(
    JSON.stringify({
      time: new Date().toISOString(),
      jobId,
      tool: state.tool,
      status,
      event,
      durationMs: Math.max(0, end - state.start),
      ...fields,
    }),
  );
}

export function jobProgress(job: Job, timeout = false) {
  const { id, tool, status } = job;
  if (
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
    !tools.has(tool) ||
    !statuses.has(status)
  )
    return;
  const state = running.get(id) ?? {
    tool,
    start: Date.parse(job.startedAt ?? job.time),
  };
  if (status === "running") {
    if (running.has(id)) return;
    running.set(id, state);
  } else running.delete(id);
  const result = job.output?.result;
  const failure =
    status === "failed" || result === "failed" || result === "blocked";
  emit(
    id,
    state,
    status,
    "status",
    {
      result: results.has(result ?? "") ? result : undefined,
      category: timeout
        ? "timeout"
        : failure
          ? (state.category ??
            (state.phase === "verification" ? "verification" : "execution"))
          : undefined,
    },
    job.endedAt ? Date.parse(job.endedAt) : Date.now(),
  );
}

export function activityProgress(id: string, detail: Record<string, unknown>) {
  const state = running.get(id);
  if (!state) return;
  const { kind, op, category } = detail;
  if (kind === "error") {
    state.category =
      typeof category === "string" && categories.has(category)
        ? category
        : "execution";
    emit(id, state, "running", "error", { category: state.category });
  } else if (kind === "retry") {
    emit(id, state, "running", "retry", { category: state.category });
  } else if (kind === "result") {
    state.category = undefined;
  } else if (kind === "action" && typeof op === "string") {
    const phase = phases.get(op);
    if (!phase) return;
    const verbose = process.env.AINELLA_LOG_VERBOSE === "true";
    if (verbose || phase !== state.phase)
      emit(id, state, "running", "phase", {
        phase,
        op: verbose ? op : undefined,
      });
    state.phase = phase;
  }
}

export function verificationProgress(id: string, attempt: number) {
  const state = running.get(id);
  if (!state) return;
  state.phase = "verification";
  state.category = undefined;
  emit(id, state, "running", "verification", { phase: state.phase, attempt });
}
