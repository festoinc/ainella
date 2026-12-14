import { test, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
test("empty repository, live planning, evaluation, reviewed push", async () => {
  const dir = mkdtempSync(tmpdir() + "/ainella-");
  const crossOrigin: string[] = [];
  const backend = createServer((req, res) => {
    crossOrigin.push(req.method + " " + req.url);
    res.end("ok");
  });
  const queue: any[] = [];
  let authenticated = false,
    callCount = 0;
  const prompts: any[] = [];
  let submissions = 0;
  let afterLogin = "<button>Sign out</button>";
  const http = createServer(async (req, res) => {
    if (req.url?.startsWith("/dummy-secret")) {
      res.setHeader("Content-Type", "text/html");
      return res.end(
        '<div role="alert">Network Error dummy-secret</div><script>console.error("dummy-secret")</script>',
      );
    }
    if (req.url === "/signin/code") {
      res.writeHead(302, { Location: "/signin" });
      return res.end();
    }
    if (req.url === "/signin" || req.url?.startsWith("/account"))
      res.setHeader("Content-Type", "text/html");
    if (req.url === "/signin")
      return res.end(
        '<form method="post" action="/account"><label>User<input name="user"></label><label>Password<input name="password" type="password"></label><button>Login</button></form>',
      );
    if (req.url === "/account") {
      submissions++;
      let body = "";
      for await (const part of req) body += part;
      const fields = new URLSearchParams(body);
      if (
        fields.get("user") !== "fake-account" ||
        fields.get("password") !== "fake-secret"
      )
        return res.end("Invalid credentials");
      return res.end("<html><body>" + afterLogin + "</body></html>");
    }
    if (req.url === "/verify") {
      let body = "";
      for await (const part of req) body += part;
      res.setHeader("Content-Type", "text/html");
      return res.end(
        new URLSearchParams(body).get("code") === "734291"
          ? "<button>Sign out</button>"
          : "Invalid verification code",
      );
    }
    if (req.url === "/profile") {
      authenticated =
        req.headers["x-user"] === "fake-account" &&
        req.headers["x-secret"] === "fake-secret";
      return res.end("fake-secret");
    }
    if (req.method === "GET") return res.end("<h1>Checkout</h1>");
    let body = "";
    for await (const part of req) body += part;
    prompts.push(JSON.parse(body));
    const entry = queue.shift();
    const actions = Array.isArray(entry) ? entry : [entry];
    const calls = actions
      .filter((a) => a?.op)
      .map(({ op, ...input }) => ({
        id: "call_" + ++callCount,
        type: "function",
        function: { name: op, arguments: JSON.stringify(input) },
      }));
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: calls.length ? null : "Unexpected plain text",
              tool_calls: calls.length ? calls : undefined,
            },
            finish_reason: calls.length ? "tool_calls" : "stop",
          },
        ],
        usage: { prompt_tokens: 2, completion_tokens: 2 },
      }),
    );
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => backend.listen(0, "127.0.0.1", r));
  const other = "http://127.0.0.1:" + (backend.address() as any).port;
  const url = "http://127.0.0.1:" + (http.address() as any).port;
  Object.assign(process.env, {
    PLAYWRIGHT_BROWSERS_PATH:
      process.env.PLAYWRIGHT_BROWSERS_PATH ||
      process.env.HOME + "/.cache/ms-playwright",
    REPO: "remote",
    DATA_DIR: dir,
    WORKSPACE: dir,
    AI_PROVIDER: "compatible",
    AI_BASE_URL: url,
    AI_MODEL: "mock",
    AINELLA_ARCHITECT: "off",
    AINELLA_MAX_AGENT_STEPS: "4",
    GIT_TOKEN: "",
  });
  try {
    const c = await import("../src/core.ts");
    const { agent } = await import("../src/agent.ts");
    execFileSync("git", ["init", "-q", "--bare", dir + "/remote"]);
    writeFileSync(
      dir + "/.gitconfig",
      '[url "file://' +
        dir +
        '/remote"]\n insteadOf = https://example.org/repo\n',
    );
    await c.setup("https://example.org/repo");
    // A slow target must not look like a broken test: the starter budget is set.
    expect(c.read("playwright.config.ts")).toContain("timeout:120000");
    expect(c.read("playwright.config.ts")).toContain("expect:{timeout:15000}");
    c.put("url", await c.git("remote", "get-url", "origin"));
    await c.sync();
    const project = {
      environments: { demo: { webUrl: url, networkPolicy: "allow-all" } },
    };
    c.put("project", project);
    const scenario = {
      id: "checkout",
      title: "Checkout",
      feature: "Orders",
      surface: "ui",
      mode: "evaluation",
      steps: [{ action: "Inspect" }],
      evaluation: {
        criteria: [{ name: "Clarity", description: "Clear title", weight: 1 }],
        passingScore: 80,
      },
    };
    queue.push(
      { op: "navigate", url },
      {
        op: "write",
        path: ".ainella/scenarios/checkout.yaml",
        content: JSON.stringify(scenario),
      },
      {
        op: "write",
        path: ".ainella/scenarios/payment.yaml",
        content: JSON.stringify({
          ...scenario,
          id: "payment",
          title: "Payment",
          mode: "automated",
          proposedImplementationFile: "tests/ui/payment.spec.ts",
        }),
      },
      { op: "finish", summary: "saved" },
    );
    const execute = (tool: string) =>
      agent(
        { id: "job", tool, args: { id: "checkout" } },
        AbortSignal.timeout(90000),
      );
    expect(await execute("test_planning")).toMatchObject({
      savedIds: ["checkout", "payment"],
      verified: false,
    });
    expect(
      c
        .search("orders")
        .map((x) => x.id)
        .sort(),
    ).toEqual(["checkout", "payment"]);
    expect(c.search("payment")[0].implementation).toBeUndefined();
    expect(() => c.read("tests/ui/payment.spec.ts")).toThrow();
    expect(prompts[0].messages[0].content).not.toMatch(
      /call verify|fixtures|process.env/,
    );
    expect(prompts[0].tool_choice).toBe("required");
    expect(prompts[0].tools.map((t: any) => t.function.name)).toContain(
      "write",
    );
    expect(prompts[0].tools.map((t: any) => t.function.name)).not.toContain(
      "verify",
    );
    expect(
      prompts[1].messages.some(
        (m: any) => m.role === "tool" && m.content.includes("Checkout"),
      ),
    ).toBe(true);
    const rejected = {
      op: "write",
      path: ".ainella/scenarios/rejected.yaml",
      content: JSON.stringify({ ...scenario, id: "rejected" }),
    };
    vi.stubEnv("AINELLA_MAX_AGENT_STEPS", "8");
    queue.push(
      rejected,
      { op: "navigate", url },
      { ...rejected, path: "tests/ui/rejected.spec.ts" },
      { ...rejected, path: ".ainella/knowledge/rejected.yaml" },
      { ...rejected, content: "id: incomplete" },
      {
        ...rejected,
        content: JSON.stringify({
          ...scenario,
          id: "rejected",
          implementation: { file: "tests/ui/rejected.spec.ts" },
        }),
      },
      { op: "wait", question: "Which feature should I investigate next?" },
    );
    expect(await execute("test_planning")).toMatchObject({ savedIds: [] });
    const events = c.activity("job");
    for (const [code, path] of [
      ["INVESTIGATION_REQUIRED", rejected.path],
      ["PLANNING_PATH_FORBIDDEN", "tests/ui/rejected.spec.ts"],
    ]) {
      const row = events.find((e) => e.detail.code === code);
      expect(row?.detail).toMatchObject({
        phase: "test_planning",
        retryable: true,
        path,
      });
      expect(row?.message).toContain(
        code === "INVESTIGATION_REQUIRED"
          ? "Open the feature"
          : "test_implementation",
      );
      expect(
        prompts.some((p) =>
          p.messages.some(
            (m: any) => m.role === "tool" && m.content.includes(row?.message),
          ),
        ),
      ).toBe(true);
    }
    expect(
      events.filter((e) => e.detail.category === "invalid_arguments"),
    ).toHaveLength(2);
    for (const path of [
      rejected.path,
      "tests/ui/rejected.spec.ts",
      ".ainella/knowledge/rejected.yaml",
    ])
      expect(() => c.read(path)).toThrow();
    vi.stubEnv("AINELLA_MAX_AGENT_STEPS", "4");
    queue.push(
      { op: "navigate", url },
      {
        op: "finish",
        result: "passed",
        scores: [70],
        reasons: ["Checkout heading present"],
      },
    );
    expect(await execute("test_run")).toMatchObject({
      result: "failed",
      total: 70,
    });
    const { editTarget } = await import("../src/maintenance.ts");
    queue.push({ op: "edit", scenarioPatch: "title: Checkout page" });
    await editTarget(
      {
        id: "checkout",
        target: "scenario",
        objective: "Rename to Checkout page",
      },
      "rename",
      AbortSignal.timeout(20000),
    );
    expect(c.search().find((x) => x.id === "checkout")?.title).toBe(
      "Checkout page",
    );
    if (process.env.TEST_INSTALL) {
      const path = "tests/ui/checkout.spec.ts";
      const source =
        "import {test,expect} from '../../fixtures/test';test('checkout',async({page,request})=>{await page.goto('/');await expect(page.locator('h1')).toHaveText('Checkout');expect((await request.get('/')).ok()).toBeTruthy()})";
      queue.push(
        { op: "read", path: "fixtures/test.ts" },
        {
          op: "write",
          path,
          content: source.replace(
            "await page.goto('/')",
            "await page.goto('/dummy-secret');expect('actual-heading').toBe('expected-heading')",
          ),
        },
        {
          op: "write",
          path: ".ainella/scenarios/checkout.yaml",
          content: JSON.stringify({
            ...scenario,
            mode: "automated",
            implementation: { file: path },
          }),
        },
        { op: "verify" },
        { op: "write", path, content: source },
        { op: "verify" },
      );
      process.env.AINELLA_MAX_AGENT_STEPS = "7";
      c.put("project", {
        environments: { demo: { webUrl: url, networkPolicy: "restricted" } },
      });
      await expect(execute("test_implementation")).rejects.toThrow(
        "Restricted network policy",
      );
      c.put("project", project);
      expect(await execute("test_implementation")).toMatchObject({
        result: "passed",
      });
      expect(queue).toHaveLength(0);
      const feedback = prompts
        .at(-2)
        .messages.filter((m: any) => m.role === "tool")
        .at(-1).content;
      expect(feedback).toContain("expected-heading");
      expect(feedback).toContain(
        "HTTP success does not confirm application success",
      );
      expect(feedback).not.toContain("dummy-secret");
      expect(feedback).toContain("actual-heading");
      expect(feedback).toContain("checkout.spec.ts:");
      expect(prompts.at(-1).messages[0].content).toContain(
        "process.env.QA_USERNAME",
      );
      queue.push({
        op: "edit",
        testSource: `test('checkout heading',async({page,request})=>{await page.goto('/');await expect(page.getByRole('heading')).toHaveText('Checkout');expect((await request.get('/')).ok()).toBeTruthy();expect((await request.patch('${other}/cart')).ok()).toBeTruthy()})`,
      });
      const edit = await editTarget(
        { id: "checkout", target: "test", objective: "Use role locator" },
        "update",
        AbortSignal.timeout(90000),
      );
      expect(edit.verified).toBe(true);
      expect(c.read(path)).toContain("getByRole");

      expect(crossOrigin).toEqual(["PATCH /cart"]);
      c.put("project", {
        environments: { demo: { webUrl: url, networkPolicy: "restricted" } },
      });
      await expect(execute("test_run")).rejects.toThrow(
        "Restricted network policy",
      );
      expect(crossOrigin).toEqual(["PATCH /cart"]);
      c.put("project", project);
      expect(await execute("test_run")).toMatchObject({ result: "passed" });
      expect(crossOrigin).toEqual(["PATCH /cart", "PATCH /cart"]);
    }
    c.put("project", {
      environments: { demo: { webUrl: url, networkPolicy: "restricted" } },
    });
    const privateURL = url + "/dummy-secret?key=dummy-secret";
    queue.push(
      {
        op: "api",
        url: privateURL,
        method: "POST",
        headers: { Cookie: "dummy-secret" },
        body: "dummy-secret",
      },
      { op: "navigate", url: privateURL },
      { op: "finish", summary: "Reviewed" },
    );
    const observed = await agent(
      { id: "network-job", tool: "coverage_analyze", args: {} },
      AbortSignal.timeout(30000),
    );
    expect(
      c
        .activity("network-job")
        .find((e) => e.detail.code === "NETWORK_POLICY_BLOCKED")?.message,
    ).toContain("request approval");
    expect(observed.network[0].events[0]).toMatchObject({
      method: "POST",
      origin: url,
      decision: "blocked",
      category: "policy",
    });
    expect(observed.network[1].events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 200, decision: "allowed" }),
        expect.objectContaining({ category: "application" }),
      ]),
    );
    expect(observed.network[1].summary).toContain("cause is unconfirmed");
    const observations = prompts
      .at(-1)
      .messages.filter((m: any) => m.role === "tool");
    expect(JSON.stringify(observations)).toContain("application");
    expect(
      JSON.stringify([prompts.at(-1), c.activity("network-job"), observed]),
    ).not.toContain("dummy-secret");
    c.put("project", project);
    vi.stubEnv("QA_PASSWORD", "host-only-secret");
    vi.stubEnv("CREDENTIALS_FILE", dir + "/credentials.yaml");
    writeFileSync(
      dir + "/credentials.yaml",
      "accounts:\n  sample: {username: fake-account, password: fake-secret, OTP: 734291}\n  incomplete: {}",
    );
    queue.push(
      { op: "read", path: "package.json" },
      { action: "oops" },
      {
        op: "api",
        url: url + "/profile",
        headers: {
          "x-user": "{{credentials.username}}",
          "x-secret": "{{credentials.password}}",
        },
      },
      { op: "finish", summary: "Reviewed" },
    );
    const profileJob = {
      id: "profile-job",
      tool: "coverage_analyze",
      args: {},
    };
    await agent(profileJob, AbortSignal.timeout(30000));
    expect(
      prompts
        .at(-1)
        .messages.some(
          (m: any) =>
            m.role === "tool" && m.content.includes("playwright test"),
        ),
    ).toBe(true);
    expect(authenticated).toBe(true);
    const context = JSON.parse(
      prompts.at(-1).messages.find((m: any) => m.role === "user").content,
    );
    expect(context.demoAccounts).toEqual({
      selectedProfile: "sample",
      profiles: [
        {
          name: "sample",
          configured: true,
          fields: [
            { name: "username", configured: true, supported: true },
            { name: "password", configured: true, supported: true },
            { name: "OTP", configured: true, supported: true },
          ],
        },
        { name: "incomplete", configured: false, fields: [] },
      ],
    });
    expect(context).not.toHaveProperty("secretNames");
    const system = prompts.at(-1).messages[0].content;
    expect(system).toMatch(
      /^You are Ainella, an autonomous professional QA engineer/,
    );
    expect(system).toContain("Use credentials.yaml as the sole source");
    expect(system).toContain("demoAccounts.profiles");
    expect(system).toContain("inspect every profile and field name");
    expect(system).toContain("missing field and blocked task");
    await expect(
      agent(
        {
          id: "missing-fields",
          tool: "test_planning",
          args: { credentialProfile: "incomplete" },
        },
        AbortSignal.timeout(5000),
      ),
    ).rejects.toThrow(/incomplete.*username, password/);
    expect(system).not.toMatch(/Ainella has already read|You are the manager/);
    expect(JSON.stringify(prompts.at(-1))).not.toMatch(
      /fake-secret|fake-account|host-only-secret|734291/,
    );
    expect(prompts.at(-1).tools.map((t: any) => t.function.name)).not.toContain(
      "write",
    );
    const activity = c.activity(profileJob.id);
    expect(activity.filter((e) => e.detail.kind === "usage")).toHaveLength(4);
    expect(activity.filter((e) => e.detail.kind === "error")).toHaveLength(1);
    expect(JSON.stringify(activity)).not.toMatch(
      /fake-secret|fake-account|undefined/,
    );
    expect(c.activity("job").some((e) => e.detail.shot)).toBe(true);
    vi.stubEnv("AINELLA_MAX_AGENT_STEPS", "6");
    const login = {
      ...scenario,
      id: "login-success",
      title: "Successful login",
      steps: [
        {
          action: "Open /signin/code",
          expected: "Normalizes to /signin",
          expectedPath: "/signin",
        },
        { action: "Submit credentials", expected: "Sign out is visible" },
      ],
      mode: "manual",
      authentication: { profile: "sample", success: { landmark: "Sign out" } },
    };
    const loginActions = [
      { op: "navigate", url: url + "/signin/code" },
      { op: "fill", label: "User", value: "{{credentials.username}}" },
      { op: "fill", label: "Password", value: "{{credentials.password}}" },
      { op: "click", role: "button", name: "Login" },
    ];
    const loginPath = ".ainella/scenarios/login-success.yaml";
    queue.push(
      ...loginActions,
      { op: "write", path: loginPath, content: JSON.stringify(login) },
      { op: "finish", summary: "saved" },
    );
    const planned = await agent(
      { id: "plan-login", tool: "test_planning", args: {} },
      AbortSignal.timeout(30000),
    );
    expect(planned.savedIds, JSON.stringify(planned)).toEqual([login.id]);
    for (const [idx, [html, result]] of [
      [afterLogin, "passed"],
      [afterLogin, "inconclusive"],
      ["", "failed"],
      ["Internal server error", "failed"],
      ["Enter verification code", "blocked"],
      ["<button>Sign out</button>Invalid credentials", "failed"],
    ].entries()) {
      afterLogin = html;
      queue.push(...loginActions, {
        op: "finish",
        summary: "signed in",
        evidence: [
          { step: 1, quote: "Login" },
          { step: 2, quote: idx === 1 ? "unobserved text" : "Sign out" },
        ],
        result: "passed",
      });
      const run = await agent(
        { id: "login-" + idx, tool: "test_run", args: { id: login.id } },
        AbortSignal.timeout(30000),
      );
      expect(run.result, JSON.stringify(run)).toBe(result);
      expect(submissions).toBe(idx + 2);
    }
    vi.stubEnv("AINELLA_MAX_AGENT_STEPS", "9");
    afterLogin =
      '<form method="post" action="/verify">Check your email<label>Code<input name="code"></label><button>Verify</button></form>';
    queue.push(
      ...loginActions,
      { op: "fill", label: "Code", value: "{{credentials.OTP}}" },
      { op: "click", role: "button", name: "Verify" },
      {
        op: "finish",
        summary: "verified",
        result: "passed",
        evidence: [
          { step: 1, quote: "Login" },
          { step: 2, quote: "Sign out" },
        ],
      },
    );
    const verified = await agent(
      { id: "static-otp", tool: "test_run", args: { id: login.id } },
      AbortSignal.timeout(30000),
    );
    expect(verified.result, JSON.stringify(verified)).toBe("passed");
    expect(
      JSON.stringify([prompts, c.activity("static-otp"), verified]),
    ).not.toContain("734291");
    if (process.env.TEST_INSTALL) {
      const path = "tests/ui/login-success.spec.ts";
      queue.push(
        { op: "read", path: "fixtures/test.ts" },
        {
          op: "write",
          path,
          content: `import {test,expect} from '../../fixtures/test';
test('login-success',async({page})=>{
  if(!process.env.QA_USERNAME || !process.env.QA_PASSWORD)throw Error('Missing profile');
  await test.step("1. Normalizes to /signin",async()=>{
    await page.goto('/signin/code');
    // ainella:check 1
  });
  await page.getByLabel('User').fill(process.env.QA_USERNAME);
  await page.getByLabel('Password').fill(process.env.QA_PASSWORD);
  await page.getByRole('button',{name:'Login'}).click();
  if(!process.env.QA_OTP)throw Error('Missing OTP');
  await page.getByLabel('Code').fill(process.env.QA_OTP);
  await page.getByRole('button',{name:'Verify'}).click();
  await test.step('2. Sign out is visible',async()=>{
    // ainella:assert-authenticated
  });
})`,
        },
        {
          op: "write",
          path: loginPath,
          content: JSON.stringify({
            ...login,
            mode: "automated",
            implementation: { file: path },
          }),
        },
        { op: "verify" },
      );
      const implemented = await agent(
        {
          id: "implement-login",
          tool: "test_implementation",
          args: { id: login.id },
        },
        AbortSignal.timeout(60000),
      );
      expect(implemented.result, JSON.stringify(implemented)).toBe("passed");
      afterLogin =
        "Check your email <label>Code<input></label><button>Verify</button> Resend";
      const otp = await agent(
        { id: "otp-login", tool: "test_run", args: { id: login.id } },
        AbortSignal.timeout(60000),
      );
      expect(otp.result, JSON.stringify(otp)).toBe("blocked");
      expect(submissions).toBe(10);
    }
    queue.push(
      { op: "write", path: "unauthorized.ts", content: "must not run" },
      { op: "read", path: 11 },
      [
        { op: "read", path: "fixtures/test.ts" },
        { op: "finish", summary: "premature" },
      ],
      { op: "read", path: "fixtures/test.ts" },
      { op: "finish", summary: "reviewed" },
    );
    expect(
      await agent(
        { ...profileJob, id: "recovery" },
        AbortSignal.timeout(30000),
      ),
    ).toMatchObject({ summary: "reviewed" });
    const recovery = c.activity("recovery");
    expect(
      recovery
        .filter((e) => e.detail.kind === "error")
        .map((e) => e.detail.category),
    ).toEqual(["unsupported_tool", "invalid_arguments"]);
    expect(
      recovery.filter(
        (e) => e.detail.kind === "action" && e.detail.op === "read",
      ),
    ).toHaveLength(1);
    expect(() => c.read("unauthorized.ts")).toThrow();
    queue.push({}, {}, {});
    await expect(
      agent({ ...profileJob, id: "no-tools" }, AbortSignal.timeout(30000)),
    ).rejects.toThrow("Three consecutive invalid tool requests");
    expect(
      c.activity("no-tools").filter((e) => e.detail.category === "no_call"),
    ).toHaveLength(3);
    vi.stubEnv("AI_PROVIDER", "opencode-go");
    vi.stubEnv("AI_MODEL", "kimi-k3");
    vi.stubEnv("OPENCODE_GO_API_KEY", "");
    await expect(execute("coverage_analyze")).rejects.toThrow(
      "OPENCODE_GO_API_KEY",
    );
    vi.stubEnv("OPENCODE_GO_API_KEY", "fake-go-key");
    const originalFetch = globalThis.fetch;
    const requests: Request[] = [];
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(input, init));
      return originalFetch(url, init);
    });
    queue.push(
      { op: "read", path: "fixtures/test.ts" },
      { op: "finish", summary: "Reviewed" },
    );
    await execute("coverage_analyze");
    expect(requests).toHaveLength(2);
    for (const req of requests) {
      expect(req.url).toBe(
        "https://opencode.ai/inference/go/openai/v1/chat/completions",
      );
      expect(req.headers.get("authorization")).toBe("Bearer fake-go-key");
      expect(req.headers.get("user-agent")).toContain("Ainella/");
      expect(req.headers.get("x-opencode-session")).toBe("job");
      expect(await req.json()).toMatchObject({ model: "kimi-k3" });
    }
    expect(() => c.file("../escape")).toThrow();
    expect(() => c.file("credentials.yaml")).toThrow();
    await expect(c.push("invalid")).rejects.toThrow();
    const preview: any = await c.push();
    expect(
      execFileSync("git", ["--git-dir", dir + "/remote", "branch"]).length,
    ).toBe(0);
    await c.push(preview.token);
    const base = c.get("base");
    execFileSync("git", [
      "--git-dir",
      dir + "/remote",
      "branch",
      base,
      preview.head,
    ]);
    const peer = dir + "/peer";
    execFileSync("git", ["clone", "-q", dir + "/remote", peer]);
    writeFileSync(peer + "/shared.md", "updated");
    const peerGit = (...args: string[]) =>
      execFileSync("git", args, { cwd: peer });
    peerGit("add", "shared.md");
    peerGit(
      "-c",
      "user.name=peer",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      "update",
    );
    peerGit("push", "-q", "origin", base);
    await c.sync();
    expect(c.read("shared.md")).toBe("updated");

    expect(
      execFileSync("git", ["--git-dir", dir + "/remote", "branch"]).toString(),
    ).toContain("ainella/");
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    backend.close();
    http.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 300000);
