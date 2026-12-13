import { test, expect, vi } from "vitest";
import { createServer } from "node:http";

const cleanSpec = `import {test, expect} from '../../fixtures/test'
test('login-success: signs in', async ({page}) => {
  await page.goto('/')
  await expect(page.getByRole('heading', {name: 'Welcome back!'})).toBeVisible()
})`;

const duplicatedSpec = `import {test, expect} from '../../fixtures/test'
test('login-success: signs in', async ({page}) => {
  const password = process.env.QA_PASSWORD
  await page.getByLabel('Password').fill(password!)
  await expect(page.getByText('Dashboard')).toBeVisible()
})`;

test("the architect review is pure and catches architectural drift", async () => {
  const { reviewArchitecture } = await import("../src/architect.ts");
  const helper = {
    path: "fixtures/signIn.ts",
    code: "export async function signIn(page) { await page.getByLabel('Password').fill(process.env.QA_PASSWORD!) }",
  };

  expect(
    reviewArchitecture({
      specPath: "tests/ui/login.spec.ts",
      source: cleanSpec,
      files: [{ path: "tests/ui/login.spec.ts", code: cleanSpec }],
    }),
  ).toEqual([]);

  const noFixture = cleanSpec.replace(
    "import {test, expect} from '../../fixtures/test'",
    "import {test, expect} from '@playwright/test'",
  );
  expect(
    reviewArchitecture({
      specPath: "tests/ui/login.spec.ts",
      source: noFixture,
      files: [{ path: "tests/ui/login.spec.ts", code: noFixture }],
    }).map((i) => i.code),
  ).toEqual(["fixture-not-used"]);

  expect(
    reviewArchitecture({
      specPath: "tests/ui/login.spec.ts",
      source: duplicatedSpec,
      files: [
        { path: "tests/ui/login.spec.ts", code: duplicatedSpec },
        helper,
      ],
    }).map((i) => i.code),
  ).toEqual(["duplicated-signin"]);

  const second = duplicatedSpec.replace("login-success", "login-two");
  expect(
    reviewArchitecture({
      specPath: "tests/ui/login.spec.ts",
      source: duplicatedSpec,
      files: [
        { path: "tests/ui/login.spec.ts", code: duplicatedSpec },
        { path: "tests/ui/other.spec.ts", code: second },
      ],
    }).map((i) => i.code),
  ).toEqual(["missing-shared-helper"]);

  const drift = `
import {test, expect} from '../../fixtures/test'
test('list: rows', async ({page}) => {
  await page.goto('https://example.org/list')
  await test.step('1. Signing in is visible', async () => {
    await expect(page.getByText('Signing in')).toBeVisible()
  })
  const row = page.getByRole('row').first()
  await expect(row).toBeVisible()
})`;
  expect(
    reviewArchitecture({
      specPath: "tests/ui/list.spec.ts",
      source: drift,
      files: [{ path: "tests/ui/list.spec.ts", code: drift }],
    }).map((i) => i.code),
  ).toEqual([
    "hardcoded-origin",
    "transient-assertion",
    "positional-row",
  ]);
});

test("the architect rewrites a flagged spec and resolves the finding", async () => {
  const improvedSpec = `import {test, expect} from '../../fixtures/test'
import { signIn } from '../../fixtures/signIn'
test('login-success: signs in', async ({page}) => {
  await signIn(page)
  await expect(page.getByText('Dashboard')).toBeVisible()
})`;
  const helper = `import type { Page } from '@playwright/test'
export async function signIn(page: Page) {
  const password = process.env.QA_PASSWORD
  if (!password) throw new Error('Missing QA_PASSWORD')
  await page.getByLabel('Password').fill(password)
}`;
  const server = createServer(async (req, res) => {
    for await (const part of req) void part;
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "c1",
                  type: "function",
                  function: {
                    name: "improve",
                    arguments: JSON.stringify({
                      summary: "Extract the shared sign-in helper",
                      files: [
                        { path: "fixtures/signIn.ts", content: helper },
                        { path: "tests/ui/login.spec.ts", content: improvedSpec },
                      ],
                    }),
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 2, completion_tokens: 2 },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = "http://127.0.0.1:" + (server.address() as any).port;
  for (const [key, value] of Object.entries({
    AI_PROVIDER: "compatible",
    AI_BASE_URL: url,
    AI_MODEL: "mock",
    DATA_DIR: "/tmp",
  }))
    vi.stubEnv(key, value);
  try {
    const { architect } = await import("../src/architect.ts");
    const { model } = await import("../src/agent.ts");
    const written: Record<string, string> = {};
    const events: string[] = [];
    const result = await architect({
      jobId: "job",
      specPath: "tests/ui/login.spec.ts",
      files: [
        { path: "tests/ui/login.spec.ts", code: duplicatedSpec },
        {
          path: "fixtures/signIn.ts",
          code: "export const signIn = () => process.env.QA_PASSWORD",
        },
      ],
      signal: AbortSignal.timeout(15000),
      modelFor: model,
      write: (path, content) => {
        written[path] = content;
      },
      log: (message) => events.push(message),
    });
    expect(result.improved).toBe(true);
    expect(written["fixtures/signIn.ts"]).toContain("export async function signIn");
    expect(written["tests/ui/login.spec.ts"]).toContain("fixtures/signIn");
    expect(events).toContain("Architect improved the test");
  } finally {
    vi.unstubAllEnvs();
    server.close();
  }
}, 60000);
