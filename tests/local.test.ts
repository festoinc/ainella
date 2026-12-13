import { test, expect, vi } from "vitest";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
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
    await c.git("add", "fixtures/test.ts");
    expect(review().staged).toContain("@playwright/test");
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

    // Simulate older tracked content, a deletion and an independently staged edit.
    const history = ".ainella/knowledge/history.md";
    c.write(history, "stale-demo-value");
    await c.commit([history]);
    unlinkSync(c.file(history));
    c.write(".gitignore", c.read(".gitignore") + "credentials.yaml\n");
    writeFileSync(
      c.root + "/credentials.yaml",
      "accounts:\n  sample: {username: demo-user-123, password: stale-demo-value}\n",
    );
    vi.stubEnv("CREDENTIALS_FILE", c.root + "/credentials.yaml");
    c.write("fixtures/test.ts", "// staged edit");
    await c.git("add", "fixtures/test.ts");
    c.write("fixtures/test.ts", "// working edit");
    const paths = ["new scenario", "other"].map(
      (name) => ".ainella/scenarios/" + name + ".yaml",
    );
    paths.forEach((path, i) => c.write(path, "id: example-" + i));
    const extra = ".ainella/scenarios/unrelated.yaml";
    c.write(extra, "id: unrelated");
    c.put("files", [...paths, history]);
    const outside = dir + "/outside.txt";
    writeFileSync(outside, "external-value");
    const link = ".ainella/scenarios/link.yaml";
    symlinkSync(outside, c.file(link));
    c.write(".ainella/knowledge/large.md", "a".repeat(64001));
    c.write(".ainella/knowledge/binary.md", "binary-value\0");
    c.write(".ainella/knowledge/leak.md", "note: stale-demo-value");
    c.write(".ainella/knowledge/key.md", "api_key: hidden-value");
    const snapshot = async () => ({
      status: await c.git(
        "--no-optional-locks",
        "status",
        "--porcelain=v1",
        "-zuall",
      ),
      index: readFileSync(c.root + "/.git/index"),
    });
    const before = await snapshot();
    const diff = review();
    expect(await snapshot()).toEqual(before);
    expect(diff.untracked).toEqual(expect.arrayContaining([...paths, extra]));
    expect(diff.untracked).not.toContain("credentials.yaml");
    expect(diff.commitPaths).toEqual([...paths, history]);
    expect(diff.working).toContain("working edit");
    expect(diff.staged).toContain("staged edit");
    expect(diff.commits).toContain("local change");
    expect(diff.omitted).toMatchObject({ working: true, commits: true });
    for (const [i, path] of paths.entries())
      expect(diff.previews).toContainEqual({
        path,
        content: "id: example-" + i,
        omitted: false,
      });
    expect(diff.previews).toContainEqual({
      path: extra,
      content: "id: unrelated",
      omitted: false,
    });
    for (const path of [
      link,
      history,
      ".ainella/knowledge/large.md",
      ".ainella/knowledge/binary.md",
    ])
      expect(diff.previews).toContainEqual({
        path,
        omitted: true,
        reason: expect.any(String),
      });
    expect(JSON.stringify(diff)).not.toMatch(
      /external-value|stale-demo-value|binary-value|hidden-value|demo-user-123/,
    );
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
