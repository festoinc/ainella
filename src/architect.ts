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
  "evidence-assertion",
] as const;

const transient =
  /\b(signing in|logging in|please wait|loading|authenticating|submitting)\b/i;

// String constants declared on one line, so a locator written with a constant can
// be compared with the same locator written with its literal.
function constants(code: string) {
  const map = new Map<string, string>();
  for (const line of code.split("\n")) {
    const m = line.match(
      /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"])(.*)\2\s*;?\s*$/,
    );
    if (m) map.set(m[1], m[3]);
  }
  return map;
}

// Every getBy* locator call with its balanced argument list, normalised so that
// the same locator compares equal across quote styles and constant indirection.
// The receiver is part of the identity: a page-level getByRole('img') and a
// row-scoped row.getByRole('img') are different locators.
function locators(code: string) {
  const consts = constants(code);
  const found: string[] = [];
  for (const m of code.matchAll(/\.(getBy[A-Z]\w*)\s*\(/g)) {
    const receiver =
      code
        .slice(0, m.index!)
        .match(/([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\[[^\]]*\])?)\s*$/) ??
      [];
    const scope = /^(?:this\.)?page$/.test(receiver[1] ?? "") ? "page" : "locator";
    let i = m.index! + m[0].length;
    const start = i;
    let depth = 1;
    while (i < code.length && depth) {
      const ch = code[i];
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (ch === "'" || ch === '"') {
        i++;
        while (i < code.length && code[i] !== ch)
          i += code[i] === "\\" ? 2 : 1;
      }
      i++;
    }
    const args = code.slice(start, depth ? i : i - 1);
    const substituted = args
      .split(/('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")/g)
      .map((part) =>
        part.startsWith("'") || part.startsWith('"')
          ? "'" + part.slice(1, -1) + "'"
          : part.replace(/\b[A-Za-z_$][\w$]*\b/g, (w) =>
              consts.has(w) ? "'" + consts.get(w)! + "'" : w,
            ),
      )
      .join("");
    found.push(`${scope}|${m[1]}(${substituted.replace(/\s+/g, "")})`);
  }
  return found;
}

// Resolve a relative import of the spec against the repo-relative file list.
function resolveImport(fromPath: string, specifier: string) {
  if (!specifier.startsWith(".")) return null;
  const parts = fromPath.split("/").slice(0, -1);
  for (const part of specifier.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/") + ".ts";
}

// Every literal that is shaped like a saved scenario step title ("N. <expected>").
// A shared helper may own the test.step call, so the title text only has to appear
// verbatim in the spec: as the test.step argument or as the literal passed to it.
const stepTitlePattern = /^\d+\.\s/;
function stepTitles(code: string) {
  return [
    ...code.matchAll(/(`[^`$]*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g),
  ]
    .map((m) => m[1].slice(1, -1).replace(/\\(["'`])/g, "$1"))
    .filter((text) => stepTitlePattern.test(text));
}

// Each test.step call with its title and normalised body, so two specs that carry
// the same choreography can be compared as step sequences rather than as text.
type StepCode = { title: string; body: string };
function stepCodes(code: string): StepCode[] {
  const found: StepCode[] = [];
  const marker =
    /test\.step\(\s*(`[^`$]*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*,/g;
  const skipString = (i: number) => {
    const quote = code[i];
    i++;
    while (i < code.length && code[i] !== quote)
      i += code[i] === "\\" ? 2 : 1;
    return i;
  };
  for (const m of code.matchAll(marker)) {
    const title = m[1].slice(1, -1).replace(/\\(["'`])/g, "$1");
    let i = m.index! + m[0].length;
    while (i < code.length && code[i] !== "{")
      i = /['"`]/.test(code[i]) ? skipString(i) + 1 : i + 1;
    if (i >= code.length) continue;
    const start = i + 1;
    let depth = 1;
    for (i++; i < code.length && depth; i++) {
      if (code[i] === "{") depth++;
      else if (code[i] === "}") depth--;
      else if (/['"`]/.test(code[i])) i = skipString(i);
    }
    const body = code
      .slice(start, depth ? i : i - 1)
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .join("\n");
    found.push({ title, body });
  }
  return found;
}

// The longest run of consecutive steps whose bodies appear in another spec, even
// when the titles differ with the scenario wording. Titles are scenario data; the
// procedure behind them is what gets extracted into one shared flow helper.
function repeatedStepRun(mine: StepCode[], other: StepCode[]) {
  const key = (list: StepCode[], from: number, size: number) =>
    list.slice(from, from + size).map((s) => s.body).join("\n@@\n");
  for (let size = Math.min(mine.length, other.length); size >= 2; size--)
    for (let i = 0; i + size <= mine.length; i++)
      for (let j = 0; j + size <= other.length; j++)
        if (key(mine, i, size) === key(other, j, size)) return size;
  return 0;
}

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

  // Only a locator that targets the transient text itself is a transient
  // assertion. A stable assertion in a step whose prose mentions "loading" is not.
  if (
    new RegExp(
      `await\\s+expect\\([^\\n]*(?:getBy[A-Z]\\w*|locator)\\([^\\n]*${transient.source}[^\\n]*\\)\\s*\\)\\.toBeVisible\\(\\)`,
      "i",
    ).test(source)
  )
    add("transient-assertion", "assert the stable outcome, not a transient or loading state");

  if (
    /getByRole\(\s*['"]row['"]\s*\)[^;]*\.filter\(\{\s*hasText:\s*\/\^?\\?d\{/.test(source) ||
    /getByRole\(\s*['"]row['"]\s*\)[^;]*\.first\(\)/.test(source) ||
    /(?:row|Row|table|Table|\btr\b)[^\n]*\.(?:first|last)\(\)|[^\n]*\.nth\(\s*0\s*\)[^\n]*(?:row|Row|tr\b)/.test(source)
  )
    add("positional-row", "identify a row by one stable visible field, not by position or a numeric pattern");

  // A page object that exists but is bypassed is architecture debt: the screen is
  // modelled twice and the copies drift. Importing *another* page object does not
  // excuse rebuilding a locator this one already owns.
  const pageObjects = files.filter((f) => /^pages\/[\w./-]+\.ts$/.test(f.path));
  const owners = pageObjects.map((f) => ({
    path: f.path,
    locators: new Set(locators(f.code)),
  }));
  const rebuilt: string[] = [];
  for (const locator of new Set(locators(source))) {
    const owner = owners.find((o) => o.locators.has(locator));
    if (owner) rebuilt.push(`${locator} (${owner.path})`);
  }
  if (rebuilt.length)
    add(
      "no-page-object",
      `use the page object instead of rebuilding ${rebuilt.slice(0, 3).join(", ")}`,
    );
  else if (
    pageObjects.length &&
    !/from\s+['"][^'"]*pages\//.test(source) &&
    (source.match(/\.getBy[A-Z]\w*\(/g) ?? []).length >= 6
  )
    add(
      "no-page-object",
      "import an existing page object from pages/ instead of rebuilding the screen with raw locators",
    );

  // The same 4+ line block in two specs is a missing helper. Four lines is the
  // shortest sequence that is a procedure rather than an incidental coincidence.
  // Only a block inside one step body counts: imports, consts and step titles are
  // shared by design and are never extractable.
  const segments = (code: string) => {
    const found: string[][] = [[]];
    for (const raw of code.split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("//")) continue;
      if (/^(?:await test\.step\(|test\(|\}\)|\}|\{)/.test(line)) {
        found.push([]);
        continue;
      }
      found[found.length - 1].push(line);
    }
    return found.filter((s) => s.length);
  };
  const mine = segments(source);
  const foreign = files
    .filter((f) => f.path !== specPath && /^tests\/.+\.spec\.ts$/.test(f.path))
    .flatMap((f) => segments(f.code))
    .map((s) => s.join("\n"));
  if (foreign.length) {
    for (const segment of mine) {
      if (segment.length < 4) continue;
      let duplicated = false;
      for (let i = 0; i + 4 <= segment.length; i++) {
        const window = segment.slice(i, i + 4);
        if (window.filter((l) => /await |expect\(/.test(l)).length < 2) continue;
        if (foreign.some((other) => other.includes(window.join("\n")))) {
          duplicated = true;
          break;
        }
      }
      if (duplicated) {
        add(
          "duplication",
          "a 4-line block is duplicated in another spec; extract a shared helper",
        );
        break;
      }
    }
  }

  // A sequence of steps repeated across specs is a missing composite helper, even
  // when each title is scenario wording and only the bodies match.
  const mineSteps = stepCodes(source);
  for (const other of files.filter(
    (f) => f.path !== specPath && /^tests\/.+\.spec\.ts$/.test(f.path),
  )) {
    const size = repeatedStepRun(mineSteps, stepCodes(other.code));
    if (size >= 2) {
      add(
        "duplication",
        `a ${size}-step procedure is duplicated in ${other.path}; extract one shared flow helper that receives the scenario's step titles`,
      );
      break;
    }
  }

  // A helper the spec imports must not re-declare landmark literals the page
  // objects already own: two copies drift apart.
  const ownedLiterals = new Set(
    pageObjects.flatMap((f) => [...constants(f.code).values()]),
  );
  for (const specifier of [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(
    (m) => m[1],
  )) {
    const path = resolveImport(specPath, specifier);
    if (!path || path === specPath) continue;
    const helper = files.find((f) => f.path === path);
    if (!helper || /^pages\//.test(path)) continue;
    const duplicated = [...constants(helper.code)].filter(
      ([, value]) => value.length >= 8 && ownedLiterals.has(value),
    );
    if (duplicated.length) {
      add(
        "duplication",
        `${helper.path} re-declares ${duplicated.map(([name]) => name).join(", ")}, already owned by a page object under pages/; import the constant instead`,
      );
      break;
    }
  }

  // Evidence goes through attach(); asserting on the attachment list or on the
  // screenshot bytes couples a product test to the runner's own plumbing.
  if (
    /expect\([^\n]*test\.info\(\)\.(?:attachments|errors)/.test(source) ||
    /expect\([^\n]*(?:screenshot|buffer|png)\.(?:subarray|length|byteLength)/i.test(
      source,
    )
  )
    add(
      "evidence-assertion",
      "attach evidence with test.info() and assert on the product, not on the attachment list or the image bytes",
    );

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
  typecheck?: (signal: AbortSignal) => Promise<void>;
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

  // The repository must still compile: an improvement that breaks a sibling spec
  // blocks every later job because verification runs tsc over the whole repo.
  const typecheck =
    input.typecheck ??
    (async (abort: AbortSignal) => {
      const tsc = c.root + "/node_modules/.bin/tsc";
      if (!existsSync(tsc)) return;
      await c.run(tsc, ["--noEmit"], abort);
    });
  const originals = new Map(files.map((f) => [f.path, f.code]));
  const revert = (written: { path: string; content: string }[]) => {
    for (const file of written) {
      const previous = originals.get(file.path);
      if (previous === undefined) remove(file.path);
      else write(file.path, previous);
    }
  };

  // The reporter matches step titles by exact text, and a shared helper may own
  // the test.step call, so the saved literals must survive the rewrite anywhere in
  // the spec.
  const savedTitles = stepTitles(source);
  type Changes = {
    summary: string;
    files: { path: string; content: string }[];
  };
  let changes: Changes | undefined;
  let rejected: { path: string; content: string }[] | undefined;
  let rejection = "";
  // A rewrite that does not compile, loses a saved step title or still fails the
  // review is usually one bad draw rather than a bad instruction: show the model
  // its own rejected files and the reason, and let it correct itself once.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await generateText({
      model: modelFor(jobId),
      abortSignal: signal,
      toolChoice: { type: "tool", toolName: "improve" },
      headers:
        c.env.AI_PROVIDER === "opencode-go"
          ? { "user-agent": "Ainella/1.0.0" }
          : undefined,
      system: `You are the internal architect of an autonomous QA engine. Rewrite generated Playwright tests so they follow the repository architecture. Rules: import the shared fixture, never the test runner directly; when more than one spec signs in, extract one shared helper under fixtures/ and import it everywhere; when a page object already exists under pages/, import it and use its getters instead of rebuilding any locator it already owns, even when the spec already imports another page object; a helper must not re-declare a landmark literal a page object already owns, import the constant; share repeated setup and pre-state assertions through one helper instead of copying the block; when several specs carry the same sequence of steps, extract one composite flow helper that receives the scenario's step titles and call it once per spec; read the profile credentials through one helper instead of repeating the field reads; remove duplicated blocks; never bake a live id or value into a locator, name it once; attach evidence with test.info() and never assert on the attachment list or the screenshot bytes; assert stable outcomes instead of transient or loading states; identify list rows by one stable visible field, never by position or a numeric pattern; navigate with relative paths or BASE_URL, never a literal origin. Preserve every scenario id, every test.step title exactly, and every existing assertion or make it stronger. Never weaken, skip or delete an assertion and never add secrets. Only files under tests/, fixtures/ or pages/ may be written. Return the complete content of every file you change. The rewritten repository must compile: import every type and constant you use and never reference a helper you did not return. Keep every saved step title verbatim in the spec: either as test.step("N. <title>", ...) or as the literal passed to the shared helper that calls test.step with it, so the reporter and the step-title guard still see the exact saved text.`,
      prompt: c.clean(
        JSON.stringify({
          specPath,
          issues: before,
          files: files.map((f) => ({ path: f.path, code: f.code })),
          ...(rejected ? { rejected, rejection } : {}),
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
    const attemptResult: Changes = (() => {
      const call = result.toolCalls[0];
      if (!call || result.toolCalls.length !== 1 || call.invalid)
        throw Error(
          "Architecture review failed: the model returned no improvement. " +
            describeIssues(before),
        );
      return call.input as Changes;
    })();
    changes = attemptResult;
    if (!changes.files.some((f) => f.path === specPath))
      throw Error(
        "Architecture review failed: the improvement did not update " + specPath + ". " + before.map((i) => i.code).join(", "),
      );
    const attemptFiles = changes.files;
    for (const file of attemptFiles) {
      if (!editable(file.path))
        throw Error("Architecture review cannot write " + file.path);
      write(file.path, file.content);
    }
    try {
      await typecheck(signal);
      const rewritten =
        attemptFiles.find((f) => f.path === specPath)?.content ?? "";
      const kept = new Set(stepTitles(rewritten));
      const lost = savedTitles.filter((t) => !kept.has(t));
      if (lost.length)
        throw Error(
          "the rewrite dropped saved step titles (" +
            lost.slice(0, 2).join(" | ") +
            "); keep each saved title verbatim in the spec, as a test.step title or as the literal passed to the shared helper",
        );
      const updated: RepoFile[] = files
        .filter((f) => !attemptFiles.some((x) => x.path === f.path))
        .concat(
          attemptFiles.map((f) => ({ path: f.path, code: f.content })),
        );
      const after = reviewArchitecture({
        specPath,
        source: rewritten,
        files: updated,
      });
      if (after.length)
        throw Error("the rewrite still fails the review: " + describeIssues(after));
      rejection = "";
      break;
    } catch (e) {
      rejection = String(e).slice(0, 1200);
      revert(attemptFiles);
      if (attempt === 2) {
        log("Architect improvement reverted: the rewrite was rejected", {
          kind: "error",
          category: "architecture",
          message: rejection.slice(0, 600),
        });
        return { improved: false, issues: before };
      }
      log("Architect improvement rejected; retrying with the reason", {
        kind: "architecture",
        message: rejection.slice(0, 600),
      });
      rejected = attemptFiles;
    }
  }
  if (!changes)
    throw Error(
      "Architecture review failed: the model returned no improvement. " +
        describeIssues(before),
    );
  log("Architect improved the test", {
    kind: "architecture",
    summary: changes.summary,
    files: changes.files.map((f) => f.path),
    resolved: before.map((i) => i.code),
  });
  return { improved: true, issues: before };
}
