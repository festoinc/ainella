import { test, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

test("a fresh document allows one more sign-in attempt, a third is refused", async () => {
  const dir = mkdtempSync(tmpdir() + "/ainella-attempts-");
  let submissions = 0;
  const queue: any[] = [];
  let seq = 0;
  const http = createServer(async (req, res) => {
    if (req.url === "/signin") {
      res.setHeader("Content-Type", "text/html");
      return res.end(
        '<form method="post" action="/account"><label>User<input name="user"></label>' +
          '<label>Password<input name="password" type="password"></label>' +
          "<button>Login</button></form>",
      );
    }
    if (req.url === "/account") {
      submissions++;
      for await (const part of req) void part;
      res.setHeader("Content-Type", "text/html");
      return res.end("<html><body><button>Sign out</button></body></html>");
    }
    for await (const part of req) void part;
    const entry = queue.shift();
    const { op, ...input } = entry ?? { op: "wait", question: "no action" };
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
                  id: "c" + ++seq,
                  type: "function",
                  function: { name: op, arguments: JSON.stringify(input) },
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
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const url = "http://127.0.0.1:" + (http.address() as any).port;
  for (const [key, value] of Object.entries({
    REPO: "local",
    DATA_DIR: dir,
    WORKSPACE: dir,
    AI_PROVIDER: "compatible",
    AI_BASE_URL: url,
    AI_MODEL: "mock",
    AINELLA_ACCESS_TOKEN: "test-access",
    AINELLA_MAX_AGENT_STEPS: "30",
    AINELLA_AUTO_COMMIT: "true",
    AINELLA_ISSUES: "off",
    CREDENTIALS_FILE: dir + "/credentials.yaml",
  }))
    vi.stubEnv(key, value);
  writeFileSync(
    dir + "/credentials.yaml",
    "accounts:\n  sample: {username: fake-account, password: fake-secret}\n",
  );
  try {
    const c = await import("../src/core.ts");
    const { agent } = await import("../src/agent.ts");
    await c.initializeWorkspace();
    await c.git("add", "--", "fixtures/test.ts");
    await c.commit();
    c.put("project", {
      environments: { demo: { webUrl: url, networkPolicy: "allow-all" } },
    });
    const rejected = {
      id: "login-rejected",
      title: "Rejected login is refused",
      feature: "authentication",
      mode: "manual",
      surface: "ui",
      steps: [{ action: "Submit credentials", expected: "Sign out is visible" }],
      authentication: { profile: "sample" },
    };
    const signIn = [
      { op: "navigate", url: url + "/signin" },
      { op: "fill", label: "User", value: "{{credentials.username}}" },
      { op: "fill", label: "Password", value: "{{credentials.password}}" },
      { op: "click", role: "button", name: "Login" },
    ];

    queue.push(
      ...signIn,
      ...signIn,
      {
        op: "write",
        path: ".ainella/scenarios/login-rejected.yaml",
        content: JSON.stringify(rejected),
      },
      { op: "finish", summary: "saved" },
    );
    const planned = await agent(
      {
        id: "plan-rejected",
        tool: "test_planning",
        args: {
          objective: "Plan a rejected login scenario",
          credentialProfile: "sample",
          environment: "demo",
        },
      },
      AbortSignal.timeout(60000),
    );
    expect(planned.error, JSON.stringify(planned)).toBeUndefined();
    expect(planned.savedIds).toEqual(["login-rejected"]);
    expect(submissions).toBe(2);

    queue.push(...signIn, ...signIn, ...signIn, {
      op: "finish",
      summary: "too many",
    });
    const third = await agent(
      {
        id: "third-attempt",
        tool: "test_planning",
        args: {
          objective: "Plan a rejected login scenario",
          credentialProfile: "sample",
          environment: "demo",
        },
      },
      AbortSignal.timeout(60000),
    );
    expect(JSON.stringify(third)).toMatch(/attempted twice/);
    expect(third.result).toBe("failed");
    expect(submissions).toBe(4);
  } finally {
    vi.unstubAllEnvs();
    http.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);
