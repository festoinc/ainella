import { test, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

test("invalid features metadata is corrected at the boundary, not as a TypeError", async () => {
  const dir = mkdtempSync(tmpdir() + "/ainella-setup-");
  vi.stubEnv("REPO", "local")
    .stubEnv("DATA_DIR", dir)
    .stubEnv("WORKSPACE", dir)
    .stubEnv("AINELLA_ACCESS_TOKEN", "test-access")
    .stubEnv("AINELLA_AUTO_COMMIT", "true");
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
      for (let i = 0; i < 500; i++) {
        const j = await call("job_status", { id });
        if (!j.shouldPoll) return j;
        await delay(50);
      }
      throw Error("Job timed out");
    }
    const config = (features: unknown) => ({
      name: "Sample",
      description: "Sample environment",
      environments: {
        demo: {
          webUrl: "http://127.0.0.1:9/",
          networkPolicy: "allow-all",
        },
      },
      policies: { maxRetries: 0 },
      roles: { user: { credentialsRef: "sample" } },
      features,
    });

    const invalid = await done(
      (await call("setup_project", { config: config("authentication") }))
        .jobId,
    );
    expect(invalid.status).toBe("waiting_for_input");
    expect(invalid.question).toMatch(/features.*list of non-blank/);
    expect(JSON.stringify(invalid)).not.toContain("TypeError");

    const fixed = await done(
      (await call("job_resume", {
        id: invalid.id,
        answer: JSON.stringify(
          config([" authentication ", "authentication", "reservations"]),
        ),
      })).jobId,
    );
    expect(fixed.status).toBe("completed");
    expect(fixed.output.missingFeatures).toEqual([
      "authentication",
      "reservations",
    ]);

    const c = await import("../src/core.ts");
    expect(c.get("project")?.features).toEqual([
      "authentication",
      "reservations",
    ]);
    // A project file written before this guard must not break reporting.
    c.put("project", { ...c.get("project"), features: "legacy" });
    expect((await call("project_status", {})).missingFeatures).toEqual([]);
    expect((await call("project_status", {})).project.features).toBe("legacy");
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);
