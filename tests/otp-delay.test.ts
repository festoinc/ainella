import { test, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";

test("a delayed verification challenge does not reject a valid code", async () => {
  const dir = mkdtempSync(tmpdir() + "/ainella-otp-delay-");
  const queue: any[] = [];
  let seq = 0;
  const http = createServer(async (req, res) => {
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/signin") {
      return res.end(
        '<form method="post" action="/account"><label>User<input name="user"></label>' +
          '<label>Password<input name="password" type="password"></label>' +
          "<button>Login</button></form>",
      );
    }
    if (req.url === "/account") {
      for await (const part of req) void part;
      // The challenge renders late, like a slow round-trip.
      return res.end(
        '<body><div id="app">Signing in</div><script>setTimeout(function(){' +
          'document.getElementById("app").innerHTML=' +
          "'<h1>Check your email</h1><label>Code<input name=code></label><button>Verify</button>'" +
          "},1500)</script></body>",
      );
    }
    if (req.url === "/verify") {
      for await (const part of req) void part;
      return res.end("<button>Sign out</button>");
    }
    for await (const part of req) void part;
    const { op, ...input } = queue.shift() ?? {
      op: "wait",
      question: "done",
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
    AINELLA_ARCHITECT: "off",
    CREDENTIALS_FILE: dir + "/credentials.yaml",
  }))
    vi.stubEnv(key, value);
  writeFileSync(
    dir + "/credentials.yaml",
    "accounts:\n  sample: {username: fake-account, password: fake-secret, OTP: \"002489\"}\n",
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
    queue.push(
      { op: "navigate", url: url + "/signin" },
      { op: "fill", label: "User", value: "{{credentials.username}}" },
      { op: "fill", label: "Password", value: "{{credentials.password}}" },
      { op: "click", role: "button", name: "Login" },
      // Entered immediately, before the delayed challenge is on the page.
      { op: "fill", label: "Code", value: "{{credentials.OTP}}" },
      { op: "wait", question: "Inspected the challenge" },
    );
    const planned = await agent(
      {
        id: "plan-otp-delay",
        tool: "test_planning",
        args: {
          objective: "Observe the verification challenge",
          credentialProfile: "sample",
          environment: "demo",
        },
      },
      AbortSignal.timeout(60000),
    );
    expect(JSON.stringify(planned)).not.toMatch(/Do not retry the code/);
    expect(planned.question).toBe("Inspected the challenge");
  } finally {
    vi.unstubAllEnvs();
    http.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);
