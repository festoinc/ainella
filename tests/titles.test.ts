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
});

test("a no-request expectation without an observed endpoint still asserts", () => {
  const code = checks({ action: "Submit", expected: "No login request" }, 1);
  expect(code).toContain("loginRequests");
  expect(code).toContain("expect(loginRequests).toBe(0)");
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
