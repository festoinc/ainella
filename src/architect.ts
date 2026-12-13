import { generateText, tool } from "ai";
import { z } from "zod";
import * as c from "./core.ts";
import { existsSync } from "node:fs";

// The internal architect runs on every created or changed spec, before
// verification. It reviews the test code for architecture (shared fixtures,
// helpers and page objects, duplication, determinism, hardcoded origins) and
// immediately rewrites it when the review finds something. Only these paths may
// be touched: it never edits scenarios, source code or configuration.

export type Issue = { code: string; path: string; detail: string };
export type RepoFile = { path: string; code: string };
const editable = (path: string) => /^(?:tests|fixtures|pages)\/[\w./-]+\.ts$/.test(path);

export const categories = [
  "fixture-not-used",
  "duplicated-signin",
  "missing-shared-helper",
  "hardcoded-origin",
  "transient-assertion",
  "positional-row",
  "no-page-object",
  "hardcoded-literal",
  "duplication",
] as const;

const transient =
  /\b(signing in|logging in|please wait|loading|authenticating|submitting)\b/i;

// Pure review: no model call, no writes. Cheap enough to run on every spec.
export function reviewArchitecture(input: {
  specPath: string;
  source: string;
  files: RepoFile[];
}) {
  const { specPath, source, files } = input;
  const issues: Issue[] = [];
  const add = (code: (typeof categories)[number], detail: string) =>
    issues.push({ code, path: specPath, detail });

  if (!/from\s+['"][^'"]*fixtures\/test['"]/.test(source))
    add("fixture-not-used", "import test and expect from the repository fixture");

  const signInSpecs = files.filter(
    (f) => /^tests\/.+\.spec\.ts$/.test(f.path) && /process\.env\.QA_PASSWORD/.test(f.code),
  );
  const signInHelpers = files.filter(
    (f) => /^(?:fixtures|pages)\//.test(f.path) && /process\.env\.QA_PASSWORD/.test(f.code),
  );
  if (/process\.env\.QA_PASSWORD/.test(source)) {
    const helper = signInHelpers.find((h) => h.path !== specPath);
    if (helper) {
      const specifier = helper.path.replace(/\.ts$/, "");
      if (!source.includes(specifier))
        add(
          "duplicated-signin",
          `reuse ${helper.path} instead of repeating the sign-in flow`,
        );
    } else if (signInSpecs.length > 1)
      add(
        "missing-shared-helper",
        `${signInSpecs.length} specs perform sign-in; extract one helper under fixtures/ or pages/`,
      );
  }

  if (/https?:\/\//.test(source))
    add("hardcoded-origin", "navigate with a relative path or BASE_URL, never a literal origin");

  if (
    transient.test(source) &&
    /await\s+expect\([^)]*\)\.toBeVisible\(\)/.test(source) &&
    new RegExp(`test\\.step\\([^)]*${transient.source}`, "i").test(source)
  )
    add("transient-assertion", "assert the stable outcome, not a transient or loading state");

  if (
    /getByRole\(\s*['"]row['"]\s*\)[^;]*\.filter\(\{\s*hasText:\s*\/\^?\\?d\{/.test(source) ||
    /getByRole\(\s*['"]row['"]\s*\)[^;]*\.first\(\)/.test(source) ||
    /(?:row|Row|table|Table|\btr\b)[^\n]*\.(?:first|last)\(\)|[^\n]*\.nth\(\s*0\s*\)[^\n]*(?:row|Row|tr\b)/.test(source)
  )
    add("positional-row", "identify a row by one stable visible field, not by position or a numeric pattern");

  // A page object that exists but is bypassed is architecture debt: the screen is
  // modelled twice and the copies drift.
  const pageObjects = files.filter((f) => /^pages\/[\w./-]+\.ts$/.test(f.path));
  if (
    pageObjects.length &&
    !/from\s+['"][^'"]*pages\//.test(source) &&
    (source.match(/\.getBy[A-Z]\w*\(/g) ?? []).length >= 6
  )
    add(
      "no-page-object",
      "import an existing page object from pages/ instead of rebuilding the screen with raw locators",
    );

  // The same 6+ line block in two specs is a missing helper.
  const lines = (code: string) =>
    code
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("//"));
  const mine = lines(source);
  const foreign = files
    .filter((f) => f.path !== specPath && /^tests\/.+\.spec\.ts$/.test(f.path))
    .map((f) => lines(f.code).join("\n"));
  if (mine.length >= 6 && foreign.length) {
    for (let i = 0; i + 6 <= mine.length && i < 200; i++) {
      const window = mine.slice(i, i + 6).join("\n");
      if (foreign.some((other) => other.includes(window))) {
        add(
          "duplication",
          "a 6-line block is duplicated in another spec; extract a shared helper",
        );
        break;
      }
    }
  }

  // A live id or value baked into a locator turns red on the next data change.
  if (
    source
      .split("\n")
      .some(
        (l) =>
          /\b\d{5,}\b/.test(l) &&
          /getBy|toHave|toContain|filter\(|expect\(/.test(l) &&
          !/test\.step\(/.test(l),
      )
  )
    add(
      "hardcoded-literal",
      "identify content by a stable field, not by a hardcoded id or value",
    );

  return issues;
}

export function describeIssues(issues: Issue[]) {
  return issues
    .map((i) => `${i.code}: ${i.path}: ${i.detail}`)
    .join("; ");
}

// One integration pass per spec: review, rewrite when needed, review again.
export async function architect(input: {
  jobId: string;
  specPath: string;
  files: RepoFile[];
  signal: AbortSignal;
  modelFor: (session: string) => any;
  write: (path: string, content: string) => void;
  remove: (path: string) => void;
  log: (message: string, detail?: Record<string, unknown>) => void;
}) {
  const { jobId, specPath, files, signal, modelFor, write, remove, log } =
    input;
  const source = files.find((f) => f.path === specPath)?.code ?? "";
  const before = reviewArchitecture({ specPath, source, files });
  if (!before.length) return { improved: false, issues: [] as Issue[] };
  log("Architecture review found issues", {
    kind: "architecture",
    issues: before.map((i) => i.code),
  });
  signal.throwIfAborted();

  const result = await generateText({
    model: modelFor(jobId),
    abortSignal: signal,
    toolChoice: { type: "tool", toolName: "improve" },
    headers:
      c.env.AI_PROVIDER === "opencode-go"
        ? { "user-agent": "Ainella/1.0.0" }
        : undefined,
    system: `You are the internal architect of an autonomous QA engine. Rewrite generated Playwright tests so they follow the repository architecture. Rules: import the shared fixture, never the test runner directly; when more than one spec signs in, extract one shared helper under fixtures/ and import it everywhere; when a page object already exists under pages/, import it instead of rebuilding the screen (model a new screen as a page object); remove duplicated blocks; never bake a live id or value into a locator; assert stable outcomes instead of transient or loading states; identify list rows by one stable visible field, never by position or a numeric pattern; navigate with relative paths or BASE_URL, never a literal origin. Preserve every scenario id, every test.step title exactly, and every existing assertion or make it stronger. Never weaken, skip or delete an assertion and never add secrets. Only files under tests/, fixtures/ or pages/ may be written. Return the complete content of every file you change.`,
    prompt: c.clean(
      JSON.stringify({
        specPath,
        issues: before,
        files: files.map((f) => ({ path: f.path, code: f.code })),
      }),
    ),
    tools: {
      improve: tool({
        description: "Write the improved files",
        inputSchema: z.strictObject({
          summary: z.string(),
          files: z.array(
            z.strictObject({ path: z.string(), content: z.string() }),
          ),
        }),
      }),
    },
  });
  const call = result.toolCalls[0];
  if (!call || result.toolCalls.length !== 1 || call.invalid)
    throw Error(
      "Architecture review failed: the model returned no improvement. " + describeIssues(before),
    );
  const changes = call.input as {
    summary: string;
    files: { path: string; content: string }[];
  };
  if (!changes.files.some((f) => f.path === specPath))
    throw Error(
      "Architecture review failed: the improvement did not update " + specPath + ". " + before.map((i) => i.code).join(", "),
    );
  const originals = new Map(files.map((f) => [f.path, f.code]));
  for (const file of changes.files) {
    if (!editable(file.path))
      throw Error("Architecture review cannot write " + file.path);
    write(file.path, file.content);
  }
  // The repository must still compile: an improvement that breaks a sibling spec
  // blocks every later job because verification runs tsc over the whole repo.
  const tsc = c.root + "/node_modules/.bin/tsc";
  if (existsSync(tsc))
    try {
      await c.run(tsc, ["--noEmit"], signal);
    } catch (e) {
      for (const file of changes.files) {
        const before = originals.get(file.path);
        if (before === undefined) remove(file.path);
        else write(file.path, before);
      }
      log("Architect improvement reverted: TypeScript failed", {
        kind: "error",
        category: "architecture",
        message: String(e).slice(0, 600),
      });
      return { improved: false, issues: before };
    }
  log("Architect improved the test", {
    kind: "architecture",
    summary: changes.summary,
    files: changes.files.map((f) => f.path),
    resolved: before.map((i) => i.code),
  });

  const updated: RepoFile[] = files
    .filter((f) => !changes.files.some((x) => x.path === f.path))
    .concat(
      changes.files.map((f) => ({ path: f.path, code: f.content })),
    );
  const after = reviewArchitecture({
    specPath,
    source: changes.files.find((f) => f.path === specPath)!.content,
    files: updated,
  });
  if (after.length)
    throw Error(
      "Architecture review failed after improvement: " + describeIssues(after),
    );
  return { improved: true, issues: before };
}
