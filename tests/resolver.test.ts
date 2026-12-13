import { test, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";

test("Ainella files and deduplicates its own failure reports", async () => {
  const dir = mkdtempSync(tmpdir() + "/ainella-resolver-");
  const calls: { method: string; path: string; body?: any }[] = [];
  let issues: any[] = [];
  let created = 0;
  const github = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const record = {
      method: req.method ?? "GET",
      path: req.url ?? "",
      body: body ? JSON.parse(body) : undefined,
    };
    calls.push(record);
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && record.path.startsWith("/repos/"))
      return res.end(JSON.stringify(issues));
    if (req.method === "POST" && /\/issues\/\d+\/comments$/.test(record.path))
      return res.end(JSON.stringify({ id: 1 }));
    if (req.method === "POST" && record.path.endsWith("/issues")) {
      created++;
      const issue = {
        number: created,
        state: "open",
        html_url: "https://example.test/issues/" + created,
        body: record.body.body,
      };
      issues = [issue, ...issues];
      return res.end(JSON.stringify(issue));
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((r) => github.listen(0, "127.0.0.1", r));
  const api = "http://127.0.0.1:" + (github.address() as any).port;
  for (const [key, value] of Object.entries({
    REPO: "local",
    DATA_DIR: dir,
    WORKSPACE: dir,
    AINELLA_ACCESS_TOKEN: "test-access",
    AINELLA_GITHUB_API: api,
    AINELLA_GITHUB_TOKEN: "test-token",
    AINELLA_ISSUE_REPO: "festoinc/ainella",
    AINELLA_RESOLVER: "off",
  }))
    vi.stubEnv(key, value);
  try {
    const c = await import("../src/core.ts");
    const { resolveFailure } = await import("../src/resolver.ts");
    await c.initializeWorkspace();
    const job = (id: string, error: string, code?: string) => {
      c.put("job:" + id, {
        id,
        tool: "test_implementation",
        status: "failed",
        time: new Date().toISOString(),
        args: { id: "scenario", objective: "Implement" },
        error,
        ...(code ? { problem: { code, phase: "test_implementation" } } : {}),
        output: { result: "failed", error },
      });
    };

    // Project-data failures never produce a ticket.
    job(
      "setup-fail",
      "SETUP_REQUIRED · test_implementation · Ainella has no approved environment to work in.",
      "SETUP_REQUIRED",
    );
    const setup = await resolveFailure("setup-fail");
    expect(setup).toMatchObject({ owner: "setup", action: "skipped" });
    expect(calls).toHaveLength(0);

    // Internal failures create an issue, then comment instead of duplicating.
    job(
      "internal-1",
      "Error: Architecture review failed after improvement: duplicated-signin: tests/ui/a.spec.ts",
    );
    const first = await resolveFailure("internal-1");
    expect(first).toMatchObject({ owner: "internal", action: "created" });
    expect(first?.url).toContain("/issues/1");
    expect(calls.at(-1)?.body?.labels).toEqual(["auto-resolver"]);
    expect(String(calls.at(-1)?.body?.body)).toContain(
      "resolver-fingerprint: " + first?.fingerprint,
    );

    job(
      "internal-2",
      "Error: Architecture review failed after improvement: duplicated-signin: tests/ui/a.spec.ts",
    );
    const second = await resolveFailure("internal-2");
    expect(second).toMatchObject({ owner: "internal", action: "commented" });
    expect(second?.url).toContain("/issues/1");
    expect(created).toBe(1);
    expect(calls.some((x) => /\/issues\/1\/comments$/.test(x.path))).toBe(true);
    // The server attaches a report to its job; mirror that for the root job.
    c.put("job:internal-1", { ...c.get("job:internal-1"), report: first });
    // A cascade of blocked jobs reports against the root job, not itself.
    c.put("pending", {
      id: "internal-1",
      branch: "b",
      head: null,
      changes: [],
      verified: false,
      ready: false,
    });
    const before = calls.length;
    job(
      "blocked-symptom",
      "PENDING_CHANGES · test_edit · The checkout has pending changes.",
      "PENDING_CHANGES",
    );
    const symptom = await resolveFailure("blocked-symptom");
    expect(symptom).toEqual(first);
    expect(calls.length).toBe(before);
    c.put("pending", null);

    // The cycle architect reports through Ainella too.
    const { reportArchitecture } = await import("../src/resolver.ts");
    expect(
      await reportArchitecture({ verdict: "PASS", categories: [] }),
    ).toMatchObject({ action: "skipped" });
    calls.length = 0;
    const arch = await reportArchitecture({
      verdict: "FAIL",
      summary: "duplicated sign-in flow",
      categories: ["duplication", "missing-shared-helper"],
      findings: [
        {
          category: "duplication",
          location: "tests/ui/a.spec.ts:20",
          detail: "same flow as b.spec.ts",
          recommendation: "reuse fixtures/sign-in.ts",
        },
      ],
    });
    expect(arch).toMatchObject({ owner: "internal", action: "created" });
    expect(String(calls.at(-1)?.body?.body)).toContain("duplication, missing-shared-helper");
    const again = await reportArchitecture({
      verdict: "FAIL",
      summary: "duplicated sign-in flow",
      categories: ["missing-shared-helper", "duplication"],
    });
    expect(again.action).toBe("commented");
  } finally {
    vi.unstubAllEnvs();
    github.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);
