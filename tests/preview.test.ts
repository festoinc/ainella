import { test, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

test("generated specs stay reviewable while secret literals stay withheld", async () => {
  const dir = mkdtempSync(tmpdir() + "/ainella-preview-");
  vi.stubEnv("REPO", "local")
    .stubEnv("WORKSPACE", dir)
    .stubEnv("DATA_DIR", dir);
  try {
    const c = await import("../src/core.ts");
    c.put("auto", false);
    await c.initializeWorkspace();
    await c.git("add", "-A");
    await c.commit();
    const { review, recordWrite, attempted, recordAttempt } = await import(
      "../src/recovery.ts"
    );
    const spec = "tests/login-success.spec.ts";
    const source = [
      "import {test, expect} from '../fixtures/test'",
      "test('login-success: signs in', async ({page}) => {",
      "  const password = process.env.QA_PASSWORD",
      "  await page.getByLabel('Password', {exact: true}).fill(password!)",
      "  test.info().annotations.push({ type: 'ainella-authenticated' })",
      "})",
    ].join("\n");
    recordWrite("job-spec", spec, source);
    const diff = review("job-spec");
    expect(diff.previews).toContainEqual({
      path: spec,
      content: source,
      omitted: false,
    });
    const rejected = "tests/ui/rejected.spec.ts";
    const fake = [
      "import {test, expect} from '../fixtures/test'",
      "const FAKE_PASSWORD = 'WrongPass!QA2024'",
      "test('rejected-login', async ({page}) => {",
      "  await page.getByLabel('Password').fill(FAKE_PASSWORD)",
      "})",
    ].join("\n");
    recordWrite("job-spec", rejected, fake);
    expect(review("job-spec").previews).toContainEqual({
      path: rejected,
      content: fake,
      omitted: false,
    });
    const secret = "tests/leaky.spec.ts";
    recordWrite("job-spec", secret, "const api_key = 'hidden-value'");
    expect(review("job-spec").previews).toContainEqual({
      path: secret,
      omitted: true,
      reason: "potential secret",
    });
    expect(attempted("job-spec", "fingerprint")).toBe(false);
    recordAttempt("job-spec", "fingerprint");
    expect(attempted("job-spec", "fingerprint")).toBe(true);
    expect(attempted("other-job", "fingerprint")).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
