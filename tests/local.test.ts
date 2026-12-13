import { test, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
test("local mode initializes once, persists edits and blocks remote operations", async () => {
  const dir = mkdtempSync(tmpdir() + "/ainella-local-");
  vi.stubEnv("REPO", "local")
    .stubEnv("WORKSPACE", dir)
    .stubEnv("DATA_DIR", dir);
  try {
    const c = await import("../src/core.ts");
    c.put("auto", false);
    await c.initializeWorkspace();
    const { review } = await import("../src/recovery.ts");
    const initial = review();
    expect(initial.commits).toBe("");
    expect(initial.commitPaths).toContain("fixtures/test.ts");
    expect(await c.git("diff", "--cached", "--name-only")).toBe("");
    await c.commit();
    c.put("auto", true);
    expect(await c.git("remote")).toBe("");
    expect(c.read("fixtures/test.ts")).toContain("playwright");
    await c.branch();
    c.write(".ainella/knowledge/test.md", "local change");
    const head = (await c.commit([".ainella/knowledge/test.md"]))?.head;
    expect(head).toBeTruthy();
    await c.initializeWorkspace();
    expect((await c.status())?.head).toBe(head);
    expect(c.read(".ainella/knowledge/test.md")).toBe("local change");
    await expect(c.setup("https://example.org/repo")).rejects.toThrow(
      "Local mode",
    );
    await expect(c.push()).rejects.toThrow("disabled");
    await expect(c.sync()).rejects.toThrow("disabled");
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
