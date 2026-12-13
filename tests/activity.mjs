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
  REPO: "local",
  AINELLA_AUTO_COMMIT: "true",
});
const { put, log, db, initializeWorkspace, write, commit } =
  await import("../src/core.ts");
await initializeWorkspace();
write(
  ".ainella/scenarios/demo.yaml",
  JSON.stringify({
    id: "demo",
    title: "Demo",
    feature: "Shop",
    surface: "ui",
    mode: "manual",
    steps: [{ action: "Open" }],
  }),
);
await commit([".ainella/scenarios/demo.yaml"]);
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
log(id, "The page displayed an error.", {
  kind: "network",
  network: {
    summary: "The page displayed an error. The cause is unconfirmed.",
    events: [
      {
        step: 1,
        action: "navigate",
        category: "response",
        method: "GET",
        origin: "https://example.test",
        decision: "allowed",
        status: 200,
        durationMs: 25,
        count: 1,
      },
    ],
    omitted: 0,
  },
});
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
  await page.getByRole("link", { name: "Activity" }).click();
  await page.getByText("Opening checkout").waitFor({ timeout: 8000 });
  await page.getByText(/The cause is unconfirmed/).click({ timeout: 5000 });
  await page.getByText(/HTTP 200/).waitFor({ timeout: 5000 });
  await page.locator(".preview").click({ timeout: 5000 });
  await click("Close");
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
  const invoke = async (name, args) => {
    const response = await rpc("tools/call", { name, arguments: args });
    assert(!response.isError, response.content[0].text);
    return JSON.parse(response.content[0].text);
  };
  const taskResult = async (name, args) => {
    const { jobId } = await invoke(name, args);
    for (let i = 0; i < 100; i++) {
      const job = await invoke("job_status", { id: jobId });
      if (!job.shouldPoll) {
        assert.equal(job.status, "completed", job.error || job.nextAction);
        return job.output;
      }
      assert.ok(["queued", "running"].includes(job.status));
      await new Promise((r) => setTimeout(r, 150));
    }
    throw Error("Job timed out");
  };
  const selection = { id: "demo", target: "scenario" };
  await taskResult("test_edit", {
    ...selection,
    changes: { title: "Updated" },
  });
  const preview = await taskResult("test_delete", selection);
  assert.equal(preview.title, "Updated");
  assert.equal((await invoke("test_list", {})).length, 1);
  await taskResult("test_delete", { ...selection, confirm: preview.token });
  assert.equal((await invoke("test_list", {})).length, 0);
  console.log("MCP edit and delete checks passed");
  const paused = await invoke("setup_project", { config: { name: "Pending" } });
  let state;
  for (let i = 0; i < 20; i++) {
    state = await invoke("job_status", { id: paused.jobId });
    if (!state.shouldPoll) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(state.status, "waiting_for_input");
  assert.equal(state.shouldPoll, false);
  assert.match(state.nextAction, /STOP POLLING/);
  assert.match(state.question, /description/);
  const resumed = await invoke("job_resume", {
    id: paused.jobId,
    answer: '{"description":"test"}',
  });
  const prior = await invoke("job_status", { id: paused.jobId });
  assert.equal(prior.resumedJobId, resumed.jobId);
  assert.equal(prior.shouldPoll, false);
  console.log("MCP pause and resume checks passed");
} finally {
  if (child.exitCode === null) {
    child.kill();
    await once(child, "exit");
  }
  await browser.close();
  await rm(dir, { recursive: true });
}
