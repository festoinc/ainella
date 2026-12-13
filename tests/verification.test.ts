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
    const { root, profileContext, clean } = await import("../src/core.ts");
    // An invented wrong-password constant is test code, not a leak.
    expect(clean("const FAKE_PASSWORD = 'WrongPass!QA2024'")).toBe(
      "const FAKE_PASSWORD = 'WrongPass!QA2024'",
    );
    expect(clean("authorization: Bearer abc123")).toBe(
      "authorization=[redacted]",
    );
    expect(() =>
      validateSource("await password.fill('{{credentials.password}}')"),
    ).toThrow("process.env.QA_PASSWORD");
    expect(() =>
      validateSource("await password.fill(process.env.QA_PASSWORD!)"),
    ).not.toThrow();
    expect(() =>
      validateSource("await code.fill('{{credentials.OTP}}')"),
    ).toThrow("QA_OTP");
    expect(() =>
      validateSource(
        "await expect(page).toHaveURL(/^https:\\/\\/demo-stable-plus\\.therevpal\\.com\\/$/)",
      ),
    ).toThrow("cross-origin");
    expect(() =>
      validateSource(
        'await expect(page).toHaveURL("https://example.org/dashboard")',
      ),
    ).toThrow("cross-origin");
    expect(() =>
      validateSource("expect(new URL(page.url()).pathname).toBe('/');"),
    ).not.toThrow();
    expect(() =>
      validateSource("await expect(page).toHaveURL(/\\/dashboard$/);"),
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
    expect(repeat.failed("verify", "Timeout 1001ms")).toBe("REPEATED_FAILURE");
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
      parseReport(report, "login", "tests/auth.spec.ts", true),
    ).toThrow("Missing executed authentication assertion");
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

test("network evidence is bounded and keeps independent signals separate", async () => {
  const { Evidence } = await import("../src/evidence.ts");
  const e = new Evidence();
  e.begin("click");
  const url =
    "https://dummy-secret:dummy-secret@example.test/dummy-secret?q=dummy-secret";
  for (let i = 0; i < 30; i++) e.request("POST", url, 11, undefined, "policy");
  e.request("POST", url, 10000, undefined, "timeout");
  e.request("POST", url, 10, undefined, "transport");
  e.request("POST", url, 8, 503);
  e.request("POST", url, 9, 200);
  e.signal("application");
  const report = e.drain()!;
  expect(report.events.map((x) => x.category)).toEqual([
    "policy",
    "timeout",
    "transport",
    "http",
    "response",
    "application",
  ]);
  expect(report.events[0]).toMatchObject({
    count: 30,
    decision: "blocked",
    step: 1,
    action: "click",
    origin: "https://example.test",
  });
  expect(report.events[1]).toMatchObject({
    durationMs: 10000,
    decision: "allowed",
  });
  expect(report.summary).toContain("cause is unconfirmed");
  expect(JSON.stringify(report)).not.toContain("dummy-secret");
  expect(e.drain()).toBeUndefined();
  e.begin("navigate");
  for (let i = 0; i < 50; i++)
    e.request("GET", "https://host" + i + ".test", 1, 200);
  e.signal("browser");
  const limited = e.drain()!;
  expect(limited.events).toHaveLength(8);
  expect(limited.omitted).toBe(43);
  expect(limited.events.at(-1)?.category).toBe("browser");
});

test("sanitizes failed Playwright attempts including trace and error-context artifacts", async () => {
  const { root } = await import("../src/core.ts");
  const { collectFailure } = await import("../src/verification.ts");
  const { Evidence } = await import("../src/evidence.ts");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { zipSync, strToU8 } = await import("fflate");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(root + "/test-artifacts-");
  try {
    const e = new Evidence();
    e.begin("verify");
    const resource = {
      snapshot: {
        time: 13,
        request: {
          method: "POST",
          url: "https://test.example/dummy-secret?q=dummy-secret",
          headers: ["dummy-secret"],
          postData: "dummy-secret",
        },
        response: {
          status: 200,
          cookies: ["dummy-secret"],
          content: "dummy-secret",
        },
      },
    };
    writeFileSync(
      dir + "/trace.zip",
      zipSync({
        "0-trace.network": strToU8(JSON.stringify(resource)),
        "trace.trace": strToU8("dummy-secret"),
      }),
    );
    writeFileSync(
      dir + "/error-context.md",
      "# Page snapshot\n\n```yaml\n- alert: Network Error dummy-secret\n```",
    );
    const result = {
      status: "timedOut",
      error: { message: "dummy-secret" },
      attachments: [
        { name: "trace", path: dir + "/trace.zip" },
        { name: "error-context", path: dir + "/error-context.md" },
      ],
    };
    await collectFailure(
      {
        config: { rootDir: root },
        suites: [
          {
            specs: [
              {
                title: "cart",
                file: "cart.spec.ts",
                tests: [{ results: [result] }],
              },
            ],
          },
        ],
      } as any,
      "cart",
      "cart.spec.ts",
      e,
    );
    const report = e.drain()!;
    expect(report.events.map((x) => x.category)).toEqual([
      "timeout",
      "response",
      "application",
    ]);
    expect(report.summary).toContain(
      "HTTP success does not confirm application success",
    );
    expect(JSON.stringify(report)).not.toContain("dummy-secret");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("positive login classification and approved session evidence", async () => {
  const { positiveLogin, criterion, confirmLogin, loginOnly } =
    await import("../src/authentication.ts");
  expect(positiveLogin({ id: "login-invalid-password" })).toBe(false);
  // The requirement is raised by the job that plans or runs a login, not by
  // every scenario that merely mentions signing in.
  expect(criterion({ id: "login-success" }, {})).toBeUndefined();
  expect(loginOnly({ id: "login-success" })).toBe(true);
  expect(loginOnly({ id: "reservations-after-sign-in" })).toBe(false);
  expect(loginOnly({ id: "login-invalid-password" })).toBe(false);
  const check = { sessionPath: "/session" };
  expect(() => criterion({ authentication: { success: check } }, {})).toThrow(
    "unapproved",
  );
  const browser = await chromium.launch();
  const server = (await import("node:http")).createServer((req, res) => {
    res.end(
      JSON.stringify({
        authenticated: req.headers.cookie === "session=approved",
      }),
    );
  });
  try {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const webUrl = "http://127.0.0.1:" + (server.address() as any).port;
    const target = { webUrl, sessionCheck: "/session" };
    const page = await browser.newPage();
    await expect(confirmLogin(page, check, target, "", false)).rejects.toThrow(
      "No positive evidence",
    );
    await page
      .context()
      .addCookies([{ url: webUrl, name: "session", value: "approved" }]);
    await confirmLogin(page, check, target, "", false);
    await expect(
      confirmLogin(page, { landmark: "Account" }, target, "Account", false),
    ).rejects.toThrow("absent before login");
    await expect(
      confirmLogin(page, { landmark: "Account" }, target, "", true),
    ).rejects.toThrow("unapproved");
  } finally {
    server.close();
    await browser.close();
  }
}, 30000);

test("a timeout does not count as a repeated failure", async () => {
  const { AttemptLimits } = await import("../src/verification.ts");
  const limits = new AttemptLimits();
  expect(limits.failed("click", "Browser action timed out.")).toBeUndefined();
  expect(limits.failed("click", "Browser action timed out.")).toBeUndefined();
  expect(limits.failed("click", "Locator not visible")).toBeUndefined();
  expect(limits.failed("click", "Locator not visible")).toBe("REPEATED_FAILURE");
});
