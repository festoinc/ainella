import { chromium } from "playwright";
import assert from "node:assert/strict";
import { preview } from "vite";
const scenario = {
  id: "login",
  title: "Authenticate with OTP",
  displayTitle: "Sign in and reach the dashboard",
  feature: "sign-in",
  mode: "automated",
  surface: "ui",
  userSummary:
    "A returning user signs in with a password and a verification code.",
  steps: [
    {
      action: "Open the sign-in page",
      expected: "The username and password fields appear.",
    },
    {
      action: "Fill credentials",
      displayAction: "Enter the saved username and password",
      expected: "The password stays hidden.",
    },
    {
      action: "Select “Login”",
      expected: "A prompt asks for a verification code.",
    },
    {
      action: "Enter the verification code",
      expected: "The “Verify” button becomes available.",
    },
    {
      action: "Select “Verify”",
      expected:
        "The dashboard opens and shows a summary of today’s property activity.",
    },
  ],
};
const jobs = ["failed", "passed"].map((result, i) => ({
  id: String(i),
  time: "2026-03-0" + (3 - i) + "T10:00:00Z",
  tool: "test_run",
  args: { id: "login" },
  status: "completed",
  output: { result, evidence: [{ step: 1, quote: "Welcome back" }] },
}));
const data = {
  project: { name: "The RevPal Demo" },
  scenarios: [scenario],
  events: [],
  jobs,
  gaps: [],
  missingFeatures: ["reservations", "navigation"],
};
const server = await preview({
  root: "ui",
  preview: { host: "127.0.0.1", port: 0 },
});
const browser = await chromium.launch();
try {
  const page = await browser.newPage({
      viewport: { width: 1440, height: 940 },
    }),
    errors = [];
  page.setDefaultTimeout(5000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/api/v1/**", (r) =>
    r.request().headers().authorization !== "Bearer fixture"
      ? r.fulfill({ status: 401 })
      : r.fulfill({
          json: r.request().url().endsWith("state")
            ? data
            : { events: [], legacy: false },
        }),
  );
  await page.goto(server.resolvedUrls.local[0]);
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.fill("input", "invalid");
  await button("Connect").click();
  await page.getByText("Check your access token.").waitFor();
  await page.fill("input", "fixture");
  await button("Connect").click();
  await page.getByText("Quick view").waitFor();
  const search = page.getByLabel("Find a scenario or feature");
  await search.fill("missing");
  await button("Clear filters").click();
  await button("Quick view").click();
  await page
    .getByRole("dialog")
    .getByText("Enter the saved username and password")
    .waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "View scenario" }).click();
  await page.getByText("Expected result").waitFor();
  assert.equal(await page.locator(".steps li").count(), 5);
  if (process.env.UI_CAPTURE)
    await page.screenshot({ path: process.env.UI_CAPTURE });
  await page.setViewportSize({ width: 390, height: 844 });
  const fits = async () =>
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  await fits();
  await page.getByRole("tab", { name: "Run history" }).click();
  await page.getByText("Failed", { exact: true }).last().click();
  await page.getByText("Welcome back").waitFor();
  await fits();
  await page.getByRole("tab", { name: "Evidence" }).click();
  await page.getByText("No browser captures for this task.").waitFor();
  await page.locator("nav").getByText("Runs").click();
  await page.locator(".recharts-surface").first().waitFor();
  await fits();
  await page.keyboard.press("Control+k");
  await page.getByRole("option").first().click();
  await page.getByText("Expected result").waitFor();
  await button("Disconnect").click();
  await button("Connect").waitFor();
  assert.deepEqual(errors, []);
  console.log("Scenario and run checks passed");
} finally {
  await browser.close();
  await server.close();
}
