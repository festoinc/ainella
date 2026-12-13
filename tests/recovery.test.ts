import { test, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

test("MCP reviews failed plans and resumes cancelled code without committing unrelated edits", async () => {
  const dir = mkdtempSync(tmpdir() + "/ainella-recover-");
  const calls: any[] = [];
  let seq = 0;
  const provider = createServer(async (req, res) => {
    if (req.method === "GET") return res.end("<h1>Cart</h1>");
    for await (const part of req) void part;
    const action = calls.shift();
    if (!action) return; // Hold a model request open until job_cancel.
    const { op, ...input } = action;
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
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
  const url = "http://127.0.0.1:" + (provider.address() as any).port;
  for (const [key, value] of Object.entries({
    REPO: "local",
    DATA_DIR: dir,
    WORKSPACE: dir,
    AI_PROVIDER: "compatible",
    AI_BASE_URL: url,
    AI_MODEL: "mock",
    AINELLA_ACCESS_TOKEN: "test-access",
    AINELLA_MAX_AGENT_STEPS: "3",
    AINELLA_AUTO_COMMIT: "true",
    AINELLA_ISSUES: "off",
  }))
    vi.stubEnv(key, value);
  const { app } = await import("../src/server.ts");
  try {
    const c = await import("../src/core.ts");
    c.put("project", {
      environments: { demo: { webUrl: url, networkPolicy: "allow-all" } },
    });
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    async function call(name: string, args: any = {}) {
      const response = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer test-access",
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
      const body: any = await response.json();
      if (body.error || body.result.isError)
        throw Error(body.error?.message ?? body.result.content[0].text);
      return JSON.parse(body.result.content[0].text);
    }
    async function done(id: string) {
      for (let i = 0; i < 500; i++) {
        const j = await call("job_status", { id });
        if (!j.shouldPoll) return j;
        await delay(50);
      }
      throw Error("Job timed out");
    }
    const scenario = (id: string) => ({
      id,
      title: id,
      feature: "cart",
      mode: "automated",
      surface: "ui",
      steps: [{ action: "Open cart", expected: "Cart heading" }],
    });
    const save = (id: string) => ({
      op: "write",
      path: ".ainella/scenarios/" + id + ".yaml",
      content: JSON.stringify(scenario(id)),
    });
    c.put("project", {
      environments: { demo: { webUrl: url, networkPolicy: "restricted" } },
    });
    calls.push(
      {
        op: "navigate",
        url: "https://other.invalid/private?token=hidden-value",
      },
      { op: "wait", question: "Approve this origin?" },
    );
    const waiting = await done(
      (await call("test_planning", { objective: "Check origin" })).jobId,
    );
    expect(waiting).toMatchObject({
      status: "waiting_for_input",
      shouldPoll: false,
      requiresInput: true,
      issues: [{ code: "NETWORK_POLICY_BLOCKED", retryable: true }],
    });
    expect(waiting.nextAction).toContain("STOP POLLING");
    expect(JSON.stringify(waiting)).not.toContain("hidden-value");
    c.put("project", {
      environments: { demo: { webUrl: url, networkPolicy: "allow-all" } },
    });
    calls.push(save("early"), save("early"));
    const repeated = await done(
      (await call("test_planning", { objective: "Plan cart" })).jobId,
    );
    expect(repeated).toMatchObject({
      status: "failed",
      shouldPoll: false,
      problem: {
        code: "REPEATED_FAILURE",
        retryable: false,
        phase: "test_planning",
      },
    });
    expect(repeated.error).toContain("INVESTIGATION_REQUIRED");
    expect(repeated.nextAction).toContain("correct its cause");
    expect(
      c.activity(repeated.id).some((row) => row.message === repeated.error),
    ).toBe(true);
    for (const autoCommit of [true, false]) {
      await call("project_settings", { autoCommit });
      const ids = ["cart" + Number(autoCommit), "other" + Number(autoCommit)];
      calls.push({ op: "navigate", url }, ...ids.map(save));
      const { jobId: id } = await call("test_planning", {
        objective: "Plan cart tests",
      });
      const failed = await done(id);
      expect(failed).toMatchObject({
        status: "failed",
        requiresReview: true,
        shouldPoll: false,
        verified: false,
        savedIds: ids,
      });
      expect(failed.error).toContain("Step limit");
      const blocked = await done(
        (await call("test_planning", { objective: "Another plan" })).jobId,
      );
      expect(blocked).toMatchObject({
        status: "failed",
        shouldPoll: false,
        problem: { code: "PENDING_CHANGES", retryable: false },
      });
      expect(blocked.nextAction).toMatch(/repository_diff.*job_recover/);
      const { tool, arguments: args } = failed.nextCall;
      const before = await call(tool, args);
      expect(before.previews.map((x: any) => x.content)).toEqual(
        ids.map((x) => save(x).content),
      );
      const commit = before.actions.find(
        (x: any) => x.arguments.action === "commit",
      );
      const path = save(ids[0]).path;
      c.write(path, "changed");
      await expect(call(commit.tool, commit.arguments)).rejects.toThrow(
        /changed/,
      );
      expect(c.read(path)).toBe("changed");
      c.write(path, save(ids[0]).content);
      await expect(call(commit.tool, commit.arguments)).rejects.toThrow(
        /Review changed/,
      );
      if (!autoCommit) {
        const resume = (await call(tool, args)).actions[0];
        calls.push({ op: "finish", summary: "Both saved" });
        const resumed = await done(
          (await call(resume.tool, resume.arguments)).jobId,
        );
        expect(resumed.status).toBe("completed");
        expect((await c.status())?.changes).toContain(ids[0]);
        expect(
          (await done((await call("repository_commit")).jobId)).status,
        ).toBe("completed");
      } else {
        c.write(".ainella/notes.md", "staged independently");
        await c.git("add", "--", ".ainella/notes.md");
        const extra = ".ainella/scenarios/unrelated scenario.yaml";
        c.write(extra, save("unrelated").content);
        const general = await call("repository_diff");
        expect(general.commitPaths).toEqual(ids.map((x) => save(x).path));
        expect(general.staged).toContain("staged independently");
        expect(general.untracked).toContain(extra);
        expect(general.previews).toContainEqual({
          path: extra,
          content: save("unrelated").content,
          omitted: false,
        });
        const reviewed = (await call(tool, args)).actions.find(
          (x: any) => x.arguments.action === "commit",
        );
        expect(await call(reviewed.tool, reviewed.arguments)).toMatchObject({
          status: "recovered",
          savedIds: ids,
        });
        expect(await c.git("diff", "--cached", "--name-only")).toBe(
          ".ainella/notes.md",
        );
        expect(
          (await c.git("show", "--format=", "--name-only", "HEAD")).split("\n"),
        ).toEqual(ids.map((x) => save(x).path));
        expect(c.read(extra)).toBe(save("unrelated").content);
        rmSync(c.file(extra));
        await c.git("rm", "-f", "--", ".ainella/notes.md");
      }
      expect((await c.status())?.changes).toBe("");
    }
    vi.stubEnv("AINELLA_MAX_AGENT_STEPS", "10");
    const spec = "tests/ui/cart1.spec.ts";
    calls.push(
      { op: "read", path: "fixtures/test.ts" },
      { op: "write", path: spec, content: "// work in progress cart1" },
    );
    const { jobId: id } = await call("test_implementation", {
      id: "cart1",
      objective: "Automate cart",
    });
    for (
      let i = 0;
      i < 300 &&
      !c
        .activity(id)
        .some((e) => e.detail.kind === "result" && e.detail.op === "write");
      i++
    )
      await delay(50);
    await call("job_cancel", { id });
    const cancelled = await done(id);
    expect(cancelled).toMatchObject({
      status: "cancelled",
      verified: false,
      pendingPaths: [spec],
      shouldPoll: false,
    });
    c.write(".ainella/notes.md", "unrelated");
    await c.git("add", "--", ".ainella/notes.md");
    const review = await call("repository_diff", { id });
    // Discard is always offered as the escape hatch from the pending lock.
    expect(review.actions.map((x: any) => x.arguments.action)).toEqual([
      "resume",
      "discard",
    ]);
    expect((await done((await call("repository_commit")).jobId)).status).toBe(
      "failed",
    );
    expect(c.read(spec)).toContain("in progress");
    expect(await c.git("diff", "--cached", "--name-only")).toBe(
      ".ainella/notes.md",
    );
    const resume = review.actions[0];
    calls.push({ op: "wait", question: "Which cart?" });
    const resumed = await done(
      (await call(resume.tool, resume.arguments)).jobId,
    );
    expect(resumed.status).toBe("waiting_for_input");
    expect((await c.status())?.branch).toBe(cancelled.branch);
    expect(c.read(".ainella/notes.md")).toBe("unrelated");
  } finally {
    await app.close();
    provider.closeAllConnections();
    provider.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);
