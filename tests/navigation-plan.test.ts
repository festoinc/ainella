import { test, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";

test("a navigation scenario may reuse the session criterion away from the landing page", async () => {
  const dir = mkdtempSync(tmpdir() + "/ainella-nav-plan-");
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
      for await (const part of req) void part;
      res.setHeader("Content-Type", "text/html");
      return res.end("<html><body><button>Sign out</button></body></html>");
    }
    if (req.url === "/reservations") {
      res.setHeader("Content-Type", "text/html");
      return res.end(
        '<html><body><h1>Reservations</h1><table><tr><td>RSV-1</td></tr></table></body></html>',
      );
    }
    for await (const part of req) void part;
    const { op, ...input } = queue.shift() ?? {
      op: "wait",
      question: "no action",
    };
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
    const { loginIntent, loginOnly } = await import("../src/authentication.ts");
    await c.initializeWorkspace();
    await c.git("add", "--", "fixtures/test.ts");
    await c.commit();
    c.put("project", {
      environments: { demo: { webUrl: url, networkPolicy: "allow-all" } },
    });
    // A follow-up scenario may mention signing in without being a login test,
    // and it does not need to repeat authentication.success.
    const reservations = {
      id: "reservations-list",
      title: "Reservations list after signing in",
      feature: "reservations",
      mode: "manual",
      surface: "ui",
      steps: [{ action: "Open reservations", expected: "RSV-1 is visible" }],
      authentication: { profile: "sample" },
    };
    // Intent is decided by the id and title, not by a recorded criterion.
    expect(loginIntent(reservations)).toBe(false);
    expect(loginOnly(reservations)).toBe(false);
    // A loose login mention still counts as auth evidence, but never as a
    // requirement to record a criterion.
    expect(loginIntent({ id: "reservations-after-sign-in" })).toBe(true);
    expect(loginOnly({ id: "reservations-after-sign-in" })).toBe(false);
    expect(loginOnly({ id: "login-success" })).toBe(true);
    expect(loginOnly({ id: "auth-successful-login-with-otp" })).toBe(true);
    expect(loginOnly({ id: "auth-rejected-password-login" })).toBe(false);
    expect(loginIntent({ id: "login-rejected" })).toBe(false);

    queue.push(
      { op: "navigate", url: url + "/signin" },
      { op: "fill", label: "User", value: "{{credentials.username}}" },
      { op: "fill", label: "Password", value: "{{credentials.password}}" },
      { op: "click", role: "button", name: "Login" },
      { op: "navigate", url: url + "/reservations" },
      {
        op: "write",
        path: ".ainella/scenarios/reservations-list.yaml",
        content: JSON.stringify(reservations),
      },
      { op: "finish", summary: "saved" },
    );
    const planned = await agent(
      {
        id: "plan-reservations",
        tool: "test_planning",
        args: {
          objective: "Plan the reservations list scenario",
          credentialProfile: "sample",
          environment: "demo",
        },
      },
      AbortSignal.timeout(60000),
    );
    expect(planned.error, JSON.stringify(planned)).toBeUndefined();
    expect(planned.savedIds).toEqual(["reservations-list"]);
  } finally {
    vi.unstubAllEnvs();
    http.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);
