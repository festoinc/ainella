import { test, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

test("a failed planning job cannot block implementation with PENDING_CHANGES", async () => {
  const dir = mkdtempSync(tmpdir() + "/ainella-settle-");
  vi.stubEnv("REPO", "local")
    .stubEnv("WORKSPACE", dir)
    .stubEnv("DATA_DIR", dir);
  try {
    const c = await import("../src/core.ts");
    c.put("auto", true);
    await c.initializeWorkspace();
    await c.git("add", "-A");
    await c.commit();
    const { recordWrite, pending, settleScenarios } = await import(
      "../src/recovery.ts"
    );
    const path = ".ainella/scenarios/auth/login.yaml";
    recordWrite(
      "plan-job",
      path,
      [
        "id: login-success",
        "title: Sign in",
        "feature: authentication",
        "mode: automated",
        "surface: ui",
        "steps:",
        "  - action: Open the sign-in form",
        "    expected: Form visible",
      ].join("\n") + "\n",
      "login-success",
    );
    expect(pending()).not.toBeNull();
    expect(await settleScenarios(AbortSignal.timeout(5000))).toBe(true);
    expect(pending()).toBeNull();
    expect((await c.status())?.changes).toBe("");
    expect(await c.git("log", "--oneline", "-1", "--name-only")).toContain(path);
    expect(c.read(path)).toContain("login-success");
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
