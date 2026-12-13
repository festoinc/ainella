import { test, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import {
  jobProgress,
  activityProgress,
  verificationProgress,
} from "../src/progress.ts";

test("stdout accepts only safe job fields, groups phases and stops at completion", () => {
  const id = randomUUID();
  const job = {
    id,
    tool: "test_implementation",
    status: "queued",
    time: new Date().toISOString(),
    args: { objective: "dummy-secret" },
  };
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    vi.stubEnv("AINELLA_LOG_VERBOSE", "false");
    jobProgress(job);
    job.status = "running";
    jobProgress(job);
    jobProgress(job);
    const detail = {
      kind: "action",
      op: "read",
      message: "dummy-secret",
      shot: "dummy-secret",
      path: "dummy-secret",
    };
    activityProgress(id, detail);
    activityProgress(id, detail);
    activityProgress(id, { ...detail, op: "dummy-secret" });
    verificationProgress(id, 1);
    activityProgress(id, {
      kind: "error",
      category: "dummy-secret",
      diagnosis: "dummy-secret",
    });
    activityProgress(id, { kind: "retry" });
    verificationProgress(id, 2);
    vi.stubEnv("AINELLA_LOG_VERBOSE", "true");
    activityProgress(id, detail);
    activityProgress(id, detail);
    jobProgress({ ...job, status: "completed", output: { result: "passed" } });
    activityProgress(id, detail);
    jobProgress({ ...job, id: "dummy-secret" });
    jobProgress({ ...job, tool: "dummy-secret" });
    expect(JSON.stringify(log.mock.calls)).not.toContain("dummy-secret");
    const rows = log.mock.calls.map(([line]) => JSON.parse(line));
    expect(rows.map((r) => r.event)).toEqual([
      "status",
      "status",
      "phase",
      "verification",
      "error",
      "retry",
      "verification",
      "phase",
      "phase",
      "status",
    ]);
    expect(rows[2].op).toBeUndefined();
    expect(rows[4].category).toBe("execution");
    expect(rows[6].attempt).toBe(2);
    expect(rows[7].op).toBe("read");
    expect(rows.at(-1)).toMatchObject({
      status: "completed",
      result: "passed",
    });
    for (const r of rows) {
      expect(r).toMatchObject({ tool: job.tool, jobId: id });
      expect(r.time).toMatch(/Z$/);
      expect(r.durationMs).toBeGreaterThanOrEqual(0);
    }
  } finally {
    log.mockRestore();
    vi.unstubAllEnvs();
  }
});
