import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Run the client on loopback inside an isolated container. No host ports,
// project files, external provider or real credentials are needed.
async function client() {
  const { createServer } = await import("node:http");
  const { setTimeout: pause } = await import("node:timers/promises");
  let calls = 0;
  const mock = createServer((req, res) => {
    req.resume();
    if (++calls > 1) return; // Hold the retry open until cancellation.
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "dummy-private-response" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 2, completion_tokens: 2 },
      }),
    );
  });
  await new Promise((resolve) => mock.listen(4500, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:3000";
  for (let i = 0; i < 200; i++) {
    if (
      await fetch(url + "/health")
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    await pause(100);
  }
  let seq = 0;
  async function call(name, args = {}) {
    const res = await fetch(url + "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + process.env.AINELLA_ACCESS_TOKEN,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++seq,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const body = await res.json();
    if (body.error || body.result.isError)
      throw Error("MCP failed for " + name);
    return JSON.parse(body.result.content[0].text);
  }
  async function run(tool, args, expected) {
    const { jobId: id } = await call(tool, args);
    let cancel = false;
    for (let i = 0; i < 300; i++) {
      const j = await call("job_status", { id });
      if (!j.shouldPoll) {
        if (j.status !== expected) throw Error(tool + " returned " + j.status);
        return { id, status: j.status, tool };
      }
      if (calls > 1 && !cancel && expected === "cancelled") {
        await call("job_cancel", { id });
        cancel = true;
      }
      await pause(100);
    }
    throw Error("Job timed out");
  }
  const jobs = [
    await run(
      "setup_project",
      { config: { name: "dummy-private-project" } },
      "waiting_for_input",
    ),
    await run(
      "setup_project",
      {
        config: {
          description: "dummy-private-description",
          environments: { demo: { webUrl: "http://127.0.0.1:4500" } },
          roles: {},
          policies: {},
        },
      },
      "completed",
    ),
    await run(
      "coverage_analyze",
      { objective: "dummy-private-prompt" },
      "cancelled",
    ),
  ];
  mock.closeAllConnections();
  mock.close();
  console.log(JSON.stringify(jobs));
}

const name = "ainella-logs-" + randomUUID();
const docker = (...args) =>
  execFileSync("docker", args, { encoding: "utf8", timeout: 90000 });
docker(
  "run",
  "-d",
  "--name",
  name,
  "--network",
  "none",
  "--init",
  "-e",
  "REPO=local",
  "-e",
  "AINELLA_ACCESS_TOKEN=dummy-private-access",
  "-e",
  "AI_PROVIDER=compatible",
  "-e",
  "AI_MODEL=dummy-private-model",
  "-e",
  "AI_API_KEY=dummy-private-secret",
  "-e",
  "AI_BASE_URL=http://127.0.0.1:4500",
  process.argv[2] || "ainella:local",
);
try {
  const jobs = JSON.parse(
    docker(
      "exec",
      name,
      "node",
      "--input-type=module",
      "-e",
      "await (" + client.toString() + ")()",
    ),
  );
  const {
    status,
    stdout: output,
    stderr,
  } = spawnSync("docker", ["logs", name], { encoding: "utf8", timeout: 10000 });
  assert.equal(status, 0);
  if ((output + stderr).includes("dummy-private"))
    throw Error("Private value in Docker logs");
  const rows = output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
  for (const job of jobs) {
    const records = rows.filter((row) => row.jobId === job.id);
    assert.deepEqual(
      records.filter((r) => r.event === "status").map((r) => r.status),
      ["queued", "running", job.status],
    );
    assert.ok(
      records.every(
        (r) =>
          r.tool === job.tool &&
          r.time.endsWith("Z") &&
          Number.isFinite(r.durationMs),
      ),
    );
    if (job.status === "cancelled") {
      assert.ok(records.some((r) => r.phase === "browser"));
      assert.ok(
        records.some((r) => r.event === "retry" && r.category === "no_call"),
      );
    }
    console.log(job.id, job.tool, job.status);
  }
} finally {
  docker("rm", "-f", "-v", name);
}
