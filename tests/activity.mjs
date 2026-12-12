import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import assert from "node:assert/strict";
const dir = await mkdtemp(tmpdir() + "/activity-");
const token = randomUUID();
Object.assign(process.env, {
  HOST: "127.0.0.2",
  DATA_DIR: dir,
  WORKSPACE: dir,
  AINELLA_ACCESS_TOKEN: token,
  REPO: "remote",
});
const { put, log, db } = await import("../src/core.ts");
const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const old = randomUUID(),
  id = randomUUID(),
  shot = id + "-" + randomUUID();
const task = {
  time: new Date().toISOString(),
  tool: "test_planning",
  status: "completed",
};
put("job:" + old, { ...task, id: old, args: { objective: "Legacy login" } });
for (const m of [
  "navigate",
  "undefined ",
  "Tokens 3982",
  "Error: Unknown action",
  "Error: Missing QA_REVPAL_PASSWORD",
])
  log(old, m);
put("job:" + id, { ...task, id, args: { objective: "Investigate checkout" } });
log(id, "running");
log(id, "AI request", {
  kind: "usage",
  totalTokens: 4056,
  inputTokens: 4000,
  outputTokens: 56,
  provider: "mock",
  model: "QA",
});
log(id, "Opening checkout", { kind: "action", op: "navigate" });
log(id, "Step finished", { kind: "result", shot, ms: 532 });
log(id, "completed");
await page.setContent("<h1>Checkout</h1>");
await page.screenshot({ path: dir + "/" + shot + ".png" });
db.close();
const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
  stdio: "inherit",
});
try {
  const url = "http://127.0.0.2:3000";
  for (let i = 0; i < 60; i++) {
    try {
      await fetch(url + "/health");
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  const rpc = async (method, params = {}) => {
    const response = await fetch(url + "/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(response.status, 200);
    const { result, error } = await response.json();
    assert.equal(error, undefined);
    return result;
  };
  const init = await rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-manager", version: "1" },
  });
  const { tools } = await rpc("tools/list");
  const name = "how_to_work_with_this_mcp";
  assert.equal(
    tools.find((t) => t.name === name)?.annotations.readOnlyHint,
    true,
  );
  const call = async (name) =>
    (await rpc("tools/call", { name, arguments: {} })).content[0].text;
  const before = await call("job_list");
  const guide = await call(name);
  assert.equal(guide, init.instructions);
  assert.match(guide, /You are the manager/);
  assert.match(guide, /test_planning/);
  assert.equal(await call(name), guide);
  assert.equal(await call("job_list"), before);
  console.log("MCP delegation checks passed");
  await page.goto(url);
  await page.fill("input", token);
  const click = (name) =>
    page.getByRole("button", { name, exact: true }).click({ timeout: 5000 });
  await click("Connect");
  await click("Activity");
  await page.getByText("Opening checkout").waitFor({ timeout: 8000 });
  await page.locator(".preview").click({ timeout: 5000 });
  await click("Close preview");
  await click("Artifacts");
  await page.locator(".preview img").waitFor();
  await click("Technical logs");
  await page.locator(".panel details").first().waitFor();
  await page
    .locator(".tasks button")
    .filter({ hasText: "Legacy login" })
    .click();
  await page
    .getByText(/Login credentials unavailable/)
    .waitFor({ timeout: 6000 });
  assert.doesNotMatch(
    await page.innerText("ol"),
    /undefined|Tokens |Unknown action/,
  );
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  }
  assert.deepEqual(errors, []);
  console.log("Activity checks passed");
} finally {
  if (child.exitCode === null) {
    child.kill();
    await once(child, "exit");
  }
  await browser.close();
  await rm(dir, { recursive: true });
}
