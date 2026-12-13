import { test, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

test("discarding a failed pending set restores the checkout so work can continue", async () => {
  const dir = mkdtempSync(tmpdir() + "/ainella-discard-");
  vi.stubEnv("REPO", "local")
    .stubEnv("WORKSPACE", dir)
    .stubEnv("DATA_DIR", dir)
    .stubEnv("AINELLA_AUTO_COMMIT", "false");
  try {
    const c = await import("../src/core.ts");
    c.put("auto", false);
    await c.initializeWorkspace();
    await c.git("add", "--", "fixtures/test.ts");
    await c.commit();
    const { recordWrite, pending, discardPending } = await import(
      "../src/recovery.ts"
    );
    const scenario = ".ainella/scenarios/auth/login.yaml";
    const spec = "tests/ui/login.spec.ts";
    const original = c.read("fixtures/test.ts");
    recordWrite(
      "failed-job",
      scenario,
      "id: login-success\ntitle: Sign in\nfeature: auth\nmode: manual\nsurface: ui\nsteps: []\n",
      "login-success",
    );
    recordWrite("failed-job", spec, "test('login-success',async()=>{})");
    recordWrite("failed-job", "fixtures/test.ts", original + "\n// pending edit\n");
    expect(pending()).not.toBeNull();

    const signal = AbortSignal.timeout(5000);
    const result = discardPending("failed-job", signal);
    expect(result.pendingPaths).toEqual([]);
    expect(pending()).toBeNull();
    expect((await c.status())?.changes).toBe("");
    expect(() => c.read(scenario)).toThrow();
    expect(() => c.read(spec)).toThrow();
    expect(c.read("fixtures/test.ts")).toBe(original);
    expect(() => discardPending("failed-job", signal)).toThrow(
      "No pending changes",
    );
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
