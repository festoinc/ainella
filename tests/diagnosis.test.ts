import { test, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

test("a failed job is packaged for the resolver without secret values", async () => {
  const dir = mkdtempSync(tmpdir() + "/ainella-diagnose-");
  vi.stubEnv("REPO", "local")
    .stubEnv("DATA_DIR", dir)
    .stubEnv("WORKSPACE", dir)
    .stubEnv("AINELLA_ACCESS_TOKEN", "test-access")
    .stubEnv("AINELLA_AUTO_COMMIT", "true")
    .stubEnv("CREDENTIALS_FILE", dir + "/credentials.yaml");
  writeFileSync(
    dir + "/credentials.yaml",
    "accounts:\n  sample: {username: demo-user, password: demo-secret-value}\n",
  );
  const { app } = await import("../src/server.ts");
  let seq = 0;
  try {
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    async function call(name: string, args: any = {}) {
      const response = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer test-access",
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++seq,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      const body: any = await response.json();
      if (body.error || body.result.isError)
        throw Error(body.error?.message ?? body.result.content[0].text);
      return JSON.parse(body.result.content[0].text);
    }
    async function done(id: string) {
      for (let i = 0; i < 400; i++) {
        const j = await call("job_status", { id });
        if (!j.shouldPoll) return j;
        await delay(50);
      }
      throw Error("Job timed out");
    }
    const c = await import("../src/core.ts");
    await c.initializeWorkspace();
    c.put("project", {
      environments: {
        demo: { webUrl: "http://127.0.0.1:9/", networkPolicy: "allow-all" },
      },
    });

    const failed = await done(
      (await call("test_run", { id: "does-not-exist", objective: "Run" }))
        .jobId,
    );
    expect(failed.status).toBe("failed");

    const report = await call("job_diagnose", { id: failed.id });
    expect(report.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(report.classification).toMatchObject({
      owner: expect.any(String),
      hint: expect.any(String),
    });
    expect(report.envelope.job).toMatchObject({
      id: failed.id,
      tool: "test_run",
      status: "failed",
    });
    expect(Array.isArray(report.envelope.events)).toBe(true);
    expect(report.envelope.context.credentials).toContainEqual({
      name: "sample",
      configured: true,
      fields: [
        { name: "username", configured: true, supported: true },
        { name: "password", configured: true, supported: true },
      ],
    });
    expect(JSON.stringify(report)).not.toContain("demo-secret-value");
    expect(JSON.stringify(report)).not.toContain("test-access");

    // Same failure shape, same fingerprint: the reporter dedupes on it.
    const again = await done(
      (await call("test_run", { id: "does-not-exist", objective: "Run" }))
        .jobId,
    );
    expect((await call("job_diagnose", { id: again.id })).fingerprint).toBe(
      report.fingerprint,
    );
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);

test("the same TypeScript failure fingerprints equally behind different wrappers", async () => {
  const { diagnose } = await import("../src/diagnosis.ts");
  const c = await import("../src/core.ts");
  const put = (id: string, error: string, code?: string) =>
    c.put("job:" + id, {
      id,
      tool: "test_implementation",
      status: "failed",
      time: new Date().toISOString(),
      args: {},
      error,
      ...(code ? { problem: { code, phase: "test_implementation" } } : {}),
      output: { result: "failed", error },
    });
  const ts =
    "tests/ui/a.spec.ts(27,17): error TS2349: This expression is not callable. Type 'Locator' has no call signatures.";
  put("wrapped", "ATTEMPT_LIMIT · test_implementation · The attempt limit was reached. Error: Command failed: ./node_modules/.bin/tsc --noEmit\n" + ts, "ATTEMPT_LIMIT");
  put("plain", "Error: Command failed: ./node_modules/.bin/tsc --noEmit\n" + ts);
  expect((await diagnose("wrapped")).fingerprint).toBe((await diagnose("plain")).fingerprint);
});
