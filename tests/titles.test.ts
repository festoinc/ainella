import { test, expect } from "vitest";
import { checks, validateTitles } from "../src/expectations.ts";

test("step titles must match the saved expectation before a browser run", () => {
  const steps = [
    { action: "Open the form", expected: "Welcome back!" },
    { action: "Sign in", expected: "Dashboard" },
  ];
  const source = `test('login-success', async ({page}) => {
  await test.step("1. Welcome back!", async () => {
    await expect(page.getByRole('heading')).toBeVisible();
  });
  await test.step("2. Dashboard", async () => {
    await expect(page.getByText('Dashboard')).toBeVisible();
  });
});`;
  expect(() => validateTitles(source, "login-success", steps)).not.toThrow();
  const drifted = source.replace("2. Dashboard", "2. Lands on the dashboard");
  expect(() => validateTitles(drifted, "login-success", steps)).toThrow(
    /step 2.*saved text/,
  );

  // A shared helper may own the test.step calls: the saved text only has to
  // appear verbatim in the spec, as the literal the helper is called with.
  const viaHelper = `test('login-success', async ({page}) => {
  await signInWithVerification(page, {
    form: "1. Welcome back!",
    dashboard: "2. Dashboard",
  });
});`;
  expect(() => validateTitles(viaHelper, "login-success", steps)).not.toThrow();
  const helperDrift = viaHelper.replace("2. Dashboard", "2. Lands on it");
  expect(() => validateTitles(helperDrift, "login-success", steps)).toThrow(
    /step 2.*saved text/,
  );
});

test("a no-request expectation without an observed endpoint still asserts", () => {
  const code = checks({ action: "Submit", expected: "No login request" }, 1);
  expect(code).toContain("loginRequests");
  expect(code).toContain("expect.poll(() => loginRequests");
  expect(code).not.toContain("waitForTimeout");
  expect(code).not.toContain("undefined");
  const exact = checks(
    { action: "Submit", expected: "No login request", noRequestPath: "/session" },
    2,
  );
  expect(exact).toContain('pathname === "/session"');
});

test("the authenticated expansion never masks the landmark assertion", async () => {
  const { assertion, marker } = await import("../src/authentication.ts");
  const ui = assertion({ landmark: "Recent Activities" }, "ui");
  expect(marker).toBe("// ainella:assert-authenticated");
  expect(ui).not.toContain("finally");
  // The landmark assertion retries first; the challenge scan only runs on
  // failure, so a settling page cannot block a successful login.
  expect(ui.indexOf("Recent Activities")).toBeLessThan(ui.indexOf("ariaSnapshot"));
  expect(ui).toContain("catch (error)");
  expect(ui).toContain("throw error");
  expect(ui.match(/Recent Activities/g)).toHaveLength(1);
  expect(ui.trim().endsWith('test.info().annotations.push({ type: "ainella-authenticated" });')).toBe(true);
  const api = assertion({ sessionPath: "/session" }, "api");
  expect(api).toContain("session.json()).authenticated");
  expect(api).toContain("ainella-authenticated");
  expect(api).not.toContain("authBody");
});

test("a pasted whole spec is accepted while a loose fragment must be one test", async () => {
  const { looksLikeCompleteSpec } = await import("../src/maintenance.ts");
  expect(looksLikeCompleteSpec("import {test} from './fixtures'\ntest('id', () => {})")).toBe(true);
  expect(looksLikeCompleteSpec("test.describe('x', () => { test('id', () => {}) })")).toBe(true);
  expect(looksLikeCompleteSpec("test('id', () => {})")).toBe(false);
  expect(looksLikeCompleteSpec("test('id', () => {});test('other', () => {})")).toBe(false);
});

test("only the form alert marks a verification code as rejected", async () => {
  const { verificationRejection } = await import("../src/authentication.ts");
  // Helper copy on a normal challenge screen must never block a valid code.
  expect(
    verificationRejection(
      [
        "- heading \"Check your email\" [level=1]",
        "- text: A 6-digit code was sent to you. If your code has expired, request a new one.",
        "- textbox \"Code\"",
        "- button \"Verify\"",
      ].join("\n"),
    ),
  ).toBeNull();
  expect(
    verificationRejection(
      [
        "- heading \"Check your email\" [level=1]",
        "- alert: Invalid verification code",
      ].join("\n"),
    ),
  ).toContain("Invalid verification code");
});

test("a sign-in helper must be reused and specs live under tests/ui or tests/api", async () => {
  const { unusedSignInHelper, specLocation } = await import(
    "../src/expectations.ts"
  );
  const helpers = [
    { path: "fixtures/test.ts", code: "export {test, expect} from '@playwright/test'" },
    {
      path: "fixtures/signIn.ts",
      code: "export const password = process.env.QA_PASSWORD",
    },
  ];
  expect(
    unusedSignInHelper(
      helpers,
      "tests/ui/login.spec.ts",
      "const password = process.env.QA_PASSWORD",
    ),
  ).toBe("fixtures/signIn.ts");
  expect(
    unusedSignInHelper(
      helpers,
      "tests/ui/login.spec.ts",
      "import {signIn} from '../../fixtures/signIn'\nawait signIn(page, process.env.QA_PASSWORD)",
    ),
  ).toBeNull();
  expect(
    unusedSignInHelper(
      helpers,
      "tests/ui/rejected.spec.ts",
      "await page.getByLabel('Password').fill('NotARealPassword-123!')",
    ),
  ).toBeNull();
  expect(specLocation("tests/ui/login.spec.ts")).toBe(true);
  expect(specLocation("tests/api/login.spec.ts")).toBe(true);
  expect(specLocation("tests/auth/login.spec.ts")).toBe(false);
  expect(specLocation("login.spec.ts")).toBe(false);
});

test("resolver classifies a missing tool call and a rejected argument pair", async () => {
  const { classify } = await import("../src/diagnosis.ts");
  expect(
    classify({
      tool: "test_edit",
      outcome: "failed",
      error:
        "AI_ToolChoiceViolationError: Model response did not contain a call to the required tool 'edit'.",
    }).owner,
  ).toBe("internal");
  expect(
    classify({
      tool: "test_edit",
      outcome: "failed",
      error: "Error: Use an objective or explicit edits, not both",
    }).owner,
  ).toBe("internal");
  expect(
    classify({
      tool: "test_run",
      outcome: "failed",
      error: "Error: Configure an approved environment",
    }).owner,
  ).not.toBe("internal");
});

test("an unresolved architectural finding is an internal defect", async () => {
  const { classify } = await import("../src/diagnosis.ts");
  expect(
    classify({
      tool: "test_implementation",
      outcome: "failed",
      error:
        "Error: Architecture review failed after improvement: duplicated-signin: tests/ui/a.spec.ts: reuse fixtures/signIn.ts",
    }).owner,
  ).toBe("internal");
});

test("an unseen verification challenge is an internal guard failure", async () => {
  const { classify } = await import("../src/diagnosis.ts");
  expect(
    classify({
      tool: "test_planning",
      outcome: "blocked",
      error:
        "The verification challenge is not visible on this page. Inspect the current page before entering the code.",
    }).owner,
  ).toBe("internal");
  expect(
    classify({
      tool: "test_planning",
      outcome: "blocked",
      error: "Verification is incomplete. Check the selected profile’s static OTP in credentials.yaml. Do not retry the code.",
    }).owner,
  ).toBe("setup");
});

test("a spec error mentioning a password field is not project data", async () => {
  const { classify } = await import("../src/diagnosis.ts");
  expect(
    classify({
      tool: "test_run",
      outcome: "failed",
      error:
        'Unverified expectations: 1. The login form is displayed with a required Login field, a required Password field and a Login button. (insert // ainella:check 1)',
    }).owner,
  ).not.toBe("setup");
  expect(
    classify({
      tool: "test_implementation",
      outcome: "failed",
      error:
        "Selected credential profile repal_user needs nonblank string fields: password. Update credentials.yaml or select a configured profile.",
    }).owner,
  ).toBe("setup");
});
