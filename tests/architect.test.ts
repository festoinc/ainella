import { test, expect, vi } from "vitest";
import { createServer } from "node:http";

const cleanSpec = `import {test, expect} from '../../fixtures/test'
test('login-success: signs in', async ({page}) => {
  await page.goto('/')
  await expect(page.getByRole('heading', {name: 'Sign in to continue'})).toBeVisible()
})`;

const duplicatedSpec = `import {test, expect} from '../../fixtures/test'
test('login-success: signs in', async ({page}) => {
  const password = process.env.QA_PASSWORD
  await page.getByLabel('Secret').fill(password!)
  await expect(page.getByText('Dashboard')).toBeVisible()
})`;

test("the architect review is pure and catches architectural drift", async () => {
  const { reviewArchitecture } = await import("../src/architect.ts");
  const helper = {
    path: "fixtures/signIn.ts",
    code: "export async function signIn(page) { await page.getByLabel('Secret').fill(process.env.QA_PASSWORD!) }",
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
  await page.getByLabel('Secret').fill(password)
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
      remove: (path) => {
        delete written[path];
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

test("the architect review flags page-object bypass, duplication and hardcoded ids", async () => {
  const { reviewArchitecture } = await import("../src/architect.ts");
  const pageObject = {
    path: "pages/orders.page.ts",
    code: "import type { Page } from '@playwright/test'\nexport class OrdersPage { constructor(private p: Page) {} }",
  };
  const inline = `import {test, expect} from '../../fixtures/test'
test('orders-list: rows', async ({page}) => {
  await expect(page.getByRole('heading', {name: 'Orders'})).toBeVisible()
  await expect(page.getByRole('textbox', {name: 'Search'})).toBeVisible()
  await expect(page.getByRole('button', {name: 'Search'})).toBeVisible()
  await expect(page.getByRole('combobox')).toBeVisible()
  await expect(page.getByRole('row').first()).toBeVisible()
  await expect(page.getByText('4820193')).toBeVisible()
  await expect(page.getByText('Acme Suites')).toBeVisible()
})`;
  const codes = reviewArchitecture({
    specPath: "tests/ui/reservations.spec.ts",
    source: inline,
    files: [{ path: "tests/ui/reservations.spec.ts", code: inline }, pageObject],
  }).map((i) => i.code);
  expect(codes).toContain("no-page-object");
  expect(codes).toContain("positional-row");
  expect(codes).toContain("hardcoded-literal");

  // The same body copied into a second spec is the missing-helper case.
  const shared = inline.replace("orders-list: rows", "second: rows");
  expect(
    reviewArchitecture({
      specPath: "tests/ui/second.spec.ts",
      source: shared,
      files: [
        { path: "tests/ui/second.spec.ts", code: shared },
        { path: "tests/ui/reservations.spec.ts", code: inline },
        pageObject,
      ],
    }).map((i) => i.code),
  ).toContain("duplication");
});

test("the architect review catches a bypassed page object, a copied pre-state block and evidence assertions", async () => {
  const { reviewArchitecture } = await import("../src/architect.ts");
  const signInPage = {
    path: "pages/sign-in.page.ts",
    code: `import {expect} from '../fixtures/test'
import type {Locator, Page} from '../fixtures/test'

const SIGN_IN_HEADING = 'Sign in to continue'
const DASHBOARD_GREETING = 'Signed in as demo user'

export class SignInPage {
  constructor(private readonly page: Page) {}
  get heading(): Locator {
    return this.page.getByRole('heading', {name: SIGN_IN_HEADING})
  }
  get dashboardGreeting(): Locator {
    return this.page.getByText(DASHBOARD_GREETING, {exact: true})
  }
  get loginField(): Locator {
    return this.page.getByRole('textbox', {name: 'Email', exact: true})
  }
  get passwordField(): Locator {
    return this.page.getByRole('textbox', {name: 'Secret', exact: true})
  }
  get loginButton(): Locator {
    return this.page.getByRole('button', {name: 'Submit', exact: true})
  }
}`,
  };
  const ordersPage = {
    path: "pages/orders.page.ts",
    code: `const NAV_LABEL = 'Orders Manage'

export class OrdersPage {
  constructor(private readonly page: Page) {}
  get navLink() {
    return this.page.getByRole('link', {name: NAV_LABEL, exact: true})
  }
  get heading() {
    return this.page.getByRole('heading', {name: 'Orders', exact: true})
  }
}`,
  };

  // The spec imports one page object but rebuilds the screen another one owns.
  // A step whose prose mentions "loading" is not a transient assertion by itself.
  const ordersSpec = `import {test, expect} from '../../fixtures/test'
import type {SignInPage} from '../../pages/sign-in.page'
test('orders-list: rows', async ({page}) => {
  await test.step('2. The list finished loading and shows the heading.', async () => {
    await page.getByRole('link', {name: 'Orders Manage', exact: true}).click()
    await expect(page.getByRole('heading', {name: 'Orders', exact: true})).toBeVisible()
  })
})`;
  expect(
    reviewArchitecture({
      specPath: "tests/ui/orders.spec.ts",
      source: ordersSpec,
      files: [
        { path: "tests/ui/orders.spec.ts", code: ordersSpec },
        signInPage,
        ordersPage,
      ],
    }).map((i) => i.detail),
  ).toHaveLength(1);
  expect(
    reviewArchitecture({
      specPath: "tests/ui/orders.spec.ts",
      source: ordersSpec,
      files: [
        { path: "tests/ui/orders.spec.ts", code: ordersSpec },
        signInPage,
        ordersPage,
      ],
    }).map((i) => i.code),
  ).toEqual(["no-page-object"]);

  // A five-line pre-state procedure copied into two specs is duplication.
  const preState = `await expect(signInPage.heading).toBeVisible()
    await expect(signInPage.loginField).toHaveValue('')
    await expect(signInPage.passwordField).toHaveValue('')
    await expect(signInPage.loginButton).toBeDisabled()`;
  const first = `import {test, expect} from '../../fixtures/test'
test('auth-one: rejected', async ({page}) => {
  await test.step('1. The form is pristine.', async () => {
    const signInPage = new SignInPage(page)
    ${preState}
  })
})`;
  const second = `import {test, expect} from '../../fixtures/test'
test('auth-two: accepted', async ({page}) => {
  await test.step('1. The form is pristine.', async () => {
    const signInPage = new SignInPage(page)
    ${preState}
  })
})`;
  for (const spec of ["tests/ui/auth-one.spec.ts", "tests/ui/auth-two.spec.ts"]) {
    expect(
      reviewArchitecture({
        specPath: spec,
        source: spec.includes("one") ? first : second,
        files: [
          { path: "tests/ui/auth-one.spec.ts", code: first },
          { path: "tests/ui/auth-two.spec.ts", code: second },
          signInPage,
        ],
      }).map((i) => i.code),
    ).toContain("duplication");
  }

  // A helper re-declaring a landmark literal a page object already owns.
  const session = {
    path: "fixtures/session.ts",
    code: `import {expect} from './test'
export const SIGNED_IN_GREETING = 'Signed in as demo user'`,
  };
  const dashboardSpec = `import {test, expect} from '../../fixtures/test'
import {SIGNED_IN_GREETING} from '../../fixtures/session'
test('dashboard: greeting', async ({page}) => {
  await expect(page.getByText(SIGNED_IN_GREETING)).toBeVisible()
})`;
  expect(
    reviewArchitecture({
      specPath: "tests/ui/dashboard.spec.ts",
      source: dashboardSpec,
      files: [
        { path: "tests/ui/dashboard.spec.ts", code: dashboardSpec },
        signInPage,
        session,
      ],
    }).map((i) => i.code),
  ).toEqual(["duplication"]);

  // Evidence belongs in attach(); asserting on the plumbing couples the product
  // test to the runner.
  const evidenceSpec = `import {test, expect} from '../../fixtures/test'
test('orders-evidence: attaches a screenshot', async ({page}) => {
  const shot = await page.screenshot()
  await test.info().attach('orders', {body: shot, contentType: 'image/png'})
  expect(shot.length).toBeGreaterThan(0)
  expect(test.info().attachments.some((a) => a.name === 'orders')).toBe(true)
})`;
  expect(
    reviewArchitecture({
      specPath: "tests/ui/orders-evidence.spec.ts",
      source: evidenceSpec,
      files: [
        { path: "tests/ui/orders-evidence.spec.ts", code: evidenceSpec },
      ],
    }).map((i) => i.code),
  ).toEqual(["evidence-assertion"]);
});

test("the architect retries a rewrite that does not compile and reverts a second failure", async () => {
  const broken = `import {test, expect} from '@playwright/test'
import {missing} from './nowhere'
test('login-success: signs in', async ({page}) => {
  await page.goto('/')
})`;
  const fixed = `import {test, expect} from '../../fixtures/test'
test('login-success: signs in', async ({page}) => {
  await page.goto('/')
})`;
  const original = `import {test, expect} from '@playwright/test'
test('login-success: signs in', async ({page}) => {
  await page.goto('/')
})`;
  const prompts: string[] = [];
  let attempts = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    prompts.push(body);
    attempts++;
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
                      summary: "Import the repository fixture",
                      files: [
                        {
                          path: "tests/ui/login.spec.ts",
                          content: attempts === 1 ? broken : fixed,
                        },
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
    let typechecks = 0;
    const result = await architect({
      jobId: "job",
      specPath: "tests/ui/login.spec.ts",
      files: [{ path: "tests/ui/login.spec.ts", code: original }],
      signal: AbortSignal.timeout(15000),
      modelFor: model,
      write: (path, content) => {
        written[path] = content;
      },
      remove: (path) => {
        delete written[path];
      },
      log: (message) => events.push(message),
      typecheck: async () => {
        if (typechecks++ === 0)
          throw new Error(
            "tests/ui/login.spec.ts(2,1): error TS2307: Cannot find module './nowhere'.",
          );
      },
    });
    expect(result.improved).toBe(true);
    expect(attempts).toBe(2);
    expect(written["tests/ui/login.spec.ts"]).toContain("fixtures/test");
    expect(prompts[1]).toContain("rejection");
    expect(prompts[1]).toContain("Cannot find module");
    expect(prompts[1]).toContain("rejected");
    expect(events).toContain(
      "Architect improvement rejected; retrying with the reason",
    );
    expect(events).toContain("Architect improved the test");

    // Two failures in a row leave the repository exactly as it was.
    attempts = 0;
    typechecks = 0;
    const again = await architect({
      jobId: "job",
      specPath: "tests/ui/login.spec.ts",
      files: [{ path: "tests/ui/login.spec.ts", code: original }],
      signal: AbortSignal.timeout(15000),
      modelFor: model,
      write: (path, content) => {
        written[path] = content;
      },
      remove: (path) => {
        delete written[path];
      },
      log: () => {},
      typecheck: async () => {
        throw new Error("tests/ui/login.spec.ts(2,1): error TS2307: Cannot find module './nowhere'.");
      },
    });
    expect(again.improved).toBe(false);
    expect(attempts).toBe(2);
    expect(written["tests/ui/login.spec.ts"]).toBe(original);
  } finally {
    vi.unstubAllEnvs();
    server.close();
  }
}, 60000);

test("the architect keeps saved step titles that move into a shared helper and rejects a rewrite that drops them", async () => {
  const original = `import {test, expect} from '../../fixtures/test'
test('login-success: signs in', async ({page}) => {
  await page.goto('https://example.test/')
  await test.step('1. The form is empty', async () => {
    await expect(page.getByRole('textbox', {name: 'Email'})).toHaveValue('')
  })
})`;
  const moved = `import {test, expect} from '../../fixtures/test'
const STEP_TITLES = {emptyForm: '1. The form is empty'}
test('login-success: signs in', async ({page}) => {
  await page.goto('/')
  await runEmptyFormStep(page, STEP_TITLES.emptyForm)
})`;
  const dropped = `import {test, expect} from '../../fixtures/test'
test('login-success: signs in', async ({page}) => {
  await page.goto('/')
  await runEmptyFormStep(page)
})`;
  let content = moved;
  const prompts: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    prompts.push(body);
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
                      summary: "Extract the step body",
                      files: [{ path: "tests/ui/login.spec.ts", content }],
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
    const run = () =>
      architect({
        jobId: "job",
        specPath: "tests/ui/login.spec.ts",
        files: [{ path: "tests/ui/login.spec.ts", code: original }],
        signal: AbortSignal.timeout(15000),
        modelFor: model,
        write: (path, value) => {
          written[path] = value;
        },
        remove: (path) => {
          delete written[path];
        },
        log: () => {},
        typecheck: async () => {},
      });

    // The saved title survives as the literal the helper is called with.
    const kept = await run();
    expect(kept.improved).toBe(true);
    expect(written["tests/ui/login.spec.ts"]).toContain("STEP_TITLES");

    // A rewrite that removes the saved text is rejected and reverted.
    content = dropped;
    prompts.length = 0;
    delete written["tests/ui/login.spec.ts"];
    const lost = await run();
    expect(lost.improved).toBe(false);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("dropped saved step titles");
    expect(written["tests/ui/login.spec.ts"]).toBe(original);
  } finally {
    vi.unstubAllEnvs();
    server.close();
  }
}, 60000);

test("the architect review flags a step procedure copied into another spec with different titles", async () => {
  const { reviewArchitecture } = await import("../src/architect.ts");
  const first = `import {test, expect} from '../../fixtures/test'
test('orders-list: rows', async ({page}) => {
  await test.step('1. The form is shown', async () => {
    await openForm(page)
  })
  await test.step('2. The name is typed', async () => {
    await typeName(page, 'Ada')
  })
  await test.step('3. The list is loaded', async () => {
    await expect(page.getByRole('row')).not.toHaveCount(0)
  })
})`;
  const second = `import {test, expect} from '../../fixtures/test'
test('orders-edit: saves', async ({page}) => {
  await test.step('1. The form is displayed', async () => {
    await openForm(page)
  })
  await test.step('2. The name is entered', async () => {
    await typeName(page, 'Ada')
  })
  await test.step('3. The saved banner appears', async () => {
    await expect(page.getByText('Saved')).toBeVisible()
  })
})`;
  const codes = reviewArchitecture({
    specPath: "tests/ui/orders-list.spec.ts",
    source: first,
    files: [
      { path: "tests/ui/orders-list.spec.ts", code: first },
      { path: "tests/ui/orders-edit.spec.ts", code: second },
    ],
  }).map((i) => i.code);
  expect(codes).toContain("duplication");

  // Distinct procedures stay unflagged.
  const other = `import {test, expect} from '../../fixtures/test'
test('orders-edit: saves', async ({page}) => {
  await test.step('1. The form is displayed', async () => {
    await openForm(page)
  })
  await test.step('2. The list is loaded', async () => {
    await expect(page.getByRole('row')).not.toHaveCount(0)
  })
})`;
  expect(
    reviewArchitecture({
      specPath: "tests/ui/orders-list.spec.ts",
      source: first,
      files: [
        { path: "tests/ui/orders-list.spec.ts", code: first },
        { path: "tests/ui/orders-edit.spec.ts", code: other },
      ],
    }).map((i) => i.code),
  ).not.toContain("duplication");
});

test("the architect review compares locators with their scope", async () => {
  const { reviewArchitecture } = await import("../src/architect.ts");
  const pageObject = {
    path: "pages/orders.page.ts",
    code: `export class OrdersPage {
  constructor(private readonly page: Page) {}
  get logo() {
    return this.page.getByRole('img', {name: 'Logo', exact: true})
  }
  reservationRow(status: string) {
    return this.page.getByRole('row').filter({has: this.page.getByRole('cell', {name: status, exact: true})})
  }
}`,
  };
  const scoped = `import {test, expect} from '../../fixtures/test'
import {OrdersPage} from '../../pages/orders.page'
test('orders-list: rows', async ({page}) => {
  const ordersPage = new OrdersPage(page)
  const row = ordersPage.reservationRow('Active')
  await expect(row.getByRole('img', {name: 'Logo', exact: true})).toBeVisible()
})`;
  expect(
    reviewArchitecture({
      specPath: "tests/ui/orders-list.spec.ts",
      source: scoped,
      files: [
        { path: "tests/ui/orders-list.spec.ts", code: scoped },
        pageObject,
      ],
    }).map((i) => i.code),
  ).not.toContain("no-page-object");

  // The same page-level locator rebuilt inline is still debt.
  const inline = scoped.replace(
    "await expect(row.getByRole('img', {name: 'Logo', exact: true})).toBeVisible()",
    "await expect(page.getByRole('img', {name: 'Logo', exact: true})).toBeVisible()",
  );
  expect(
    reviewArchitecture({
      specPath: "tests/ui/orders-list.spec.ts",
      source: inline,
      files: [
        { path: "tests/ui/orders-list.spec.ts", code: inline },
        pageObject,
      ],
    }).map((i) => i.code),
  ).toContain("no-page-object");
});

test("the architect review sees a flow re-assembled from a helper's steps and a helper that sleeps", async () => {
  const { reviewArchitecture } = await import("../src/architect.ts");
  const helper = {
    path: "fixtures/signIn.ts",
    code: `export async function signInWithOtp(page, titles) {
  const fields = fieldsOf(page)
  await test.step(titles.challenge, async () => {
    await fields.submit.click()
    await expect(fields.challengeHeading).toBeVisible()
    await expect(fields.codeField).toBeVisible()
    await expect(fields.verifyButton).toBeDisabled()
  })
  await test.step(titles.code, async () => {
    await fields.codeField.fill(otp)
    await expect(fields.challengeHeading).toBeVisible()
    await expect(fields.verifyButton).toBeEnabled()
  })
}
async function expectNoAuthRequest(page, action) {
  await action()
  await page.waitForTimeout(500)
}`,
  };
  const spec = `import {test, expect} from '../../fixtures/test'
import {signInWithOtp} from '../../fixtures/signIn'
test('orders-list: rows', async ({page}) => {
  const {submit, challengeHeading, codeField, verifyButton} = fieldsOf(page)
  await test.step('1. The challenge is displayed', async () => {
    await submit.click()
    await expect(challengeHeading).toBeVisible()
    await expect(codeField).toBeVisible()
    await expect(verifyButton).toBeDisabled()
  })
  await test.step('2. The code is entered', async () => {
    await codeField.fill(otp)
    await expect(challengeHeading).toBeVisible()
    await expect(verifyButton).toBeEnabled()
  })
})`;
  const codes = reviewArchitecture({
    specPath: "tests/ui/orders-list.spec.ts",
    source: spec,
    files: [
      { path: "tests/ui/orders-list.spec.ts", code: spec },
      helper,
    ],
  }).map((i) => i.code);
  expect(codes).toContain("duplication");
  expect(codes).toContain("fixed-sleep");
});

test("the architect survives a model answer without the required tool call", async () => {
  const original = `import {test, expect} from '@playwright/test'
test('login-success: signs in', async ({page}) => {
  await page.goto('https://example.test/')
})`;
  const prompts: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    prompts.push(body);
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "I would rather not." },
            finish_reason: "stop",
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
      files: [{ path: "tests/ui/login.spec.ts", code: original }],
      signal: AbortSignal.timeout(30000),
      modelFor: model,
      write: (path, content) => {
        written[path] = content;
      },
      remove: (path) => {
        delete written[path];
      },
      log: (message) => events.push(message),
      typecheck: async () => {},
    });
    // The job must not fail: the spec stays as it was and the review keeps its
    // findings for the cycle-level report.
    expect(result.improved).toBe(false);
    expect(prompts).toHaveLength(2);
    expect(written["tests/ui/login.spec.ts"]).toBeUndefined();
    expect(events).toContain("Architect improvement rejected; retrying with the reason");
    expect(events).toContain("Architect improvement reverted: the rewrite was rejected");
  } finally {
    vi.unstubAllEnvs();
    server.close();
  }
}, 60000);
