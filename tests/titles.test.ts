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
