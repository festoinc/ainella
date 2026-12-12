import { test, expect, vi } from "vitest";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { chromium } from "playwright";
import { locatorFor } from "../src/actions.ts";

test("credential guard, bounded repairs, and matching JSON reports", async () => {
  const dir = mkdtempSync(tmpdir() + "/verification-");
  vi.stubEnv("DATA_DIR", dir).stubEnv("WORKSPACE", dir);
  try {
    const { AttemptLimits, validateSource, parseReport } =
      await import("../src/verification.ts");
    const { root, profileContext } = await import("../src/core.ts");
    expect(() =>
      validateSource("await password.fill('{{credentials.password}}')"),
    ).toThrow("process.env.QA_PASSWORD");
    expect(() =>
      validateSource("await password.fill(process.env.QA_PASSWORD!)"),
    ).not.toThrow();
    const limits = new AttemptLimits();
    limits.verify("1");
    expect(() => limits.verify("1")).toThrow("already ran");
    for (const n of ["2", "3", "4"]) limits.verify(n);
    expect(() => limits.verify("5")).toThrow("repair attempts");
    for (let i = 0; i < 3; i++) limits.browser("Login");
    expect(() => limits.browser("Login")).toThrow("identical");
    const repeat = new AttemptLimits();
    expect(repeat.failed("verify", "Timeout 1000ms")).toBeUndefined();
    repeat.succeeded("write");
    expect(repeat.failed("verify", "Timeout 1001ms")).toMatch(/twice/);
    const result: any = {
      status: "failed",
      error: {
        message: "Expected: dashboard\nReceived: fake-secret",
        location: { file: "auth.spec.ts", line: 23, column: 5 },
      },
    };
    const run: any = {
      projectName: "chromium",
      expectedStatus: "passed",
      status: "unexpected",
      results: [result],
    };
    const report: any = {
      config: { rootDir: root + "/tests" },
      suites: [
        {
          specs: [],
          suites: [
            {
              specs: [
                { file: "auth.spec.ts", title: "login: success", tests: [run] },
              ],
            },
          ],
        },
      ],
    };
    const parse = () => parseReport(report, "login", "tests/auth.spec.ts");
    profileContext.run({ password: "fake-secret" }, () =>
      expect(parse).toThrow(
        /auth.spec.ts:23:5\nExpected: dashboard\nReceived: \[redacted\]/,
      ),
    );
    for (const status of ["flaky", "skipped", "unexpected"]) {
      run.status = status;
      expect(parse).toThrow();
    }
    run.status = "expected";
    result.status = "passed";
    expect(parse()).toMatch("1 passed");
    expect(() =>
      parseReport(report, "login-other", "tests/auth.spec.ts"),
    ).toThrow("No passing test");
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true });
  }
}, 30000);

test("interactive locators distinguish labels, exact roles and CSS", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(
      '<label>Password<input type="password"></label><button>Login</button><button>Login help</button>',
    );
    await locatorFor(page, { label: "Password" }).fill("synthetic");
    expect(await locatorFor(page, { selector: "input" }).inputValue()).toBe(
      "synthetic",
    );
    expect(
      await locatorFor(page, {
        role: "button",
        name: "Login",
        exact: true,
      }).count(),
    ).toBe(1);
    expect(() =>
      locatorFor(page, { selector: "input", label: "Password" }),
    ).toThrow();
  } finally {
    await browser.close();
  }
}, 30000);
