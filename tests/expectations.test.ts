import { test, expect, vi } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { expandChecks, validateChecks } from "../src/expectations.ts";

test("empty login catches a request despite aria-disabled, checks normalized path and username-only state, and rechecks the shared spec", async () => {
  const dir = mkdtempSync(tmpdir() + "/ain-step-");
  vi.stubEnv(
    "PLAYWRIGHT_BROWSERS_PATH",
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
      process.env.HOME + "/.cache/ms-playwright",
  );
  vi.stubEnv("DATA_DIR", dir)
    .stubEnv("WORKSPACE", dir)
    .stubEnv("REPO", "local")
    .stubEnv("AINELLA_AUTO_COMMIT", "true");
  let broken = true,
    requests = 0,
    siblings = 0;
  const server = createServer((req, res) => {
    if (req.url === "/login/code") {
      res.writeHead(302, { Location: "/login" });
      return res.end();
    }
    if (req.url === "/session") {
      requests++;
      return res.end("ok");
    }
    if (req.url === "/sibling") {
      siblings++;
      return res.end("ok");
    }
    res.setHeader("Content-Type", "text/html");
    res.end(
      '<input><button aria-disabled="true" ' +
        (broken ? "onclick=\"fetch('/session',{method:'POST'})\"" : "") +
        ">Log in</button>",
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const c = await import("../src/core.ts");
    const { runPlaywright } = await import("../src/verification.ts");
    const { Evidence } = await import("../src/evidence.ts");
    const { editTarget } = await import("../src/maintenance.ts");
    const url = "http://127.0.0.1:" + (server.address() as any).port;
    await c.initializeWorkspace();
    c.put("project", {
      environments: { demo: { webUrl: url, networkPolicy: "allow-all" } },
    });
    const steps = [
      {
        action: "Open /login/code",
        expected: "Normalizes to /login",
        expectedPath: "/login",
      },
      { action: "Check empty fields", expected: "Submit disabled" },
      {
        action: "Try submitting empty fields",
        expected: "No login request",
        noRequestPath: "/session",
      },
      { action: "Fill username only", expected: "Submit disabled" },
    ];
    const path = "tests/ui/auth.spec.ts";
    const id = "required-fields";
    const src = `test('required-fields',async({page})=>{
 const submit=page.getByRole('button');
 await test.step("1. Normalizes to /login",async()=>{
 await page.goto('/login/code');
 // ainella:check 1
 });
 await test.step("2. Submit disabled",async()=>{await expect(submit).toBeDisabled()});
 await test.step("3. No login request",async()=>{
 // ainella:check 3
 });
 await test.step("4. Submit disabled",async()=>{
 await page.locator('input').fill("demo");
 await expect(submit).toBeDisabled();
 });
});`;
    const sibling =
      "test('second',async({request})=>{expect((await request.get('/sibling')).ok()).toBeTruthy()});";
    const spec = (source: string) =>
      "import {test,expect} from '../../fixtures/test';\n" +
      source +
      "\n" +
      sibling;
    const expanded = expandChecks(src, steps);
    expect(() => validateChecks(src, id, steps)).toThrow("No login request");
    validateChecks(expanded, id, steps);
    const signal = AbortSignal.timeout(160000);
    const run = () =>
      runPlaywright(
        path,
        id,
        signal,
        { BASE_URL: url },
        new Evidence(),
        false,
        steps,
      );
    symlinkSync(
      process.cwd() + "/node_modules",
      c.root + "/node_modules",
      "dir",
    );
    c.write(path, spec(expanded));
    await expect(run()).rejects.toThrow(/Expected: 0/);
    expect(requests).toBe(1);
    broken = false;
    c.write(
      path,
      spec(expanded.replace("await expect(submit).toBeDisabled();", "")),
    );
    await expect(run()).rejects.toThrow("4. Submit disabled");
    c.write(path, spec(expanded));
    await expect(run()).resolves.toContain("1 passed");
    expect(requests).toBe(1);
    if (process.env.TEST_INSTALL) {
      rmSync(c.root + "/node_modules");
      for (const name of [id, "second"])
        c.write(
          ".ainella/scenarios/" + name + ".yaml",
          JSON.stringify({
            id: name,
            title: name,
            feature: "Sign in",
            mode: "automated",
            surface: "ui",
            implementation: { file: path },
            steps: name === id ? steps : [{ action: "check" }],
          }),
        );
      await c.index();
      await c.commit([
        path,
        ".ainella/scenarios/" + id + ".yaml",
        ".ainella/scenarios/second.yaml",
      ]);
      const edited = await editTarget(
        {
          target: "test",
          id,
          testSource: expanded.replace('fill("demo")', 'fill("example")'),
        },
        "edit-shared",
        signal,
      );
      expect(edited.verified).toBe(true);
      expect(siblings).toBe(1);
      expect(c.read(path)).toContain(sibling);
      expect(c.read(path)).toContain("required-fields");
    }
  } finally {
    server.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 180000);
