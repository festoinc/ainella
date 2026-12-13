import { uncovered, type Step } from "./expectations.ts";
import { urlGuidance } from "./guidance.ts";
import { AuthStop, otpMessage } from "./authentication.ts";
import { unzipSync } from "fflate";
import { Evidence, timedOut, visibleError } from "./evidence.ts";
import { randomUUID } from "node:crypto";
import { readFile, unlink, realpath, stat } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { relative, resolve } from "node:path";
import type { JSONReport, JSONReportSuite } from "@playwright/test/reporter";
import { clean, data, root, run } from "./core.ts";

export function diagnostic(text: string) {
  return clean(
    stripVTControlCharacters(text)
      .replace(/https?:\/\/[^\s]+/gi, (url) =>
        URL.canParse(url) ? new URL(url).origin : "[url]",
      )
      .replace(
        /^.*\b(?:authorization|cookie|headers?|postData|request body|response body|console\.(?:log|error))\s*[:=(].*$/gim,
        "[redacted]",
      ),
  )
    .trim()
    .slice(0, 3500);
}

// Read only failure metadata. Never pass trace entries, snapshots or browser
// messages to the model, event store or MCP client.
export async function collectFailure(
  report: JSONReport,
  id: string,
  path: string,
  evidence: Evidence,
) {
  let remaining = 16 * 1024 * 1024;
  async function visit(suite: JSONReportSuite) {
    for (const spec of suite.specs) {
      if (
        relative(root, resolve(report.config.rootDir, spec.file)) !== path ||
        !new RegExp("(?:^|[^\\w-])" + id + "(?=$|[^\\w-])").test(spec.title)
      )
        continue;
      for (const test of spec.tests) {
        const result = test.results.find(
          (r) => r.status === "failed" || r.status === "timedOut",
        );
        if (!result) continue;
        if (result.status === "timedOut" || timedOut(result.error?.message))
          evidence.signal("timeout");
        for (const a of result.attachments ?? []) {
          if (!a.path || !["trace", "error-context"].includes(a.name)) continue;
          try {
            const f = await realpath(a.path);
            if (!f.startsWith(root + "/")) continue;
            const info = await stat(f);
            if (!info.isFile() || info.size > remaining) continue;
            remaining -= info.size;
            const bytes = await readFile(f);
            if (a.name === "error-context") {
              const snapshot = bytes
                .toString()
                .match(
                  /# Page snapshot\s+\x60{3}yaml\n([\s\S]*?)\n\x60{3}/,
                )?.[1];
              if (snapshot && visibleError.test(snapshot))
                evidence.signal("application");
              continue;
            }
            const files = unzipSync(bytes, {
              filter: (entry) => {
                if (
                  !entry.name.endsWith(".network") ||
                  entry.originalSize > remaining
                )
                  return false;
                remaining -= entry.originalSize;
                return true;
              },
            });
            for (const data of Object.values(files)) {
              for (const line of new TextDecoder().decode(data).split("\n")) {
                if (!line) continue;
                const r = JSON.parse(line).snapshot;
                if (
                  typeof r?.request?.url !== "string" ||
                  typeof r.request.method !== "string"
                )
                  continue;
                const status = Number(r.response?.status);
                const failure = r.response?._failureText;
                if (!status && !failure) continue;
                evidence.request(
                  r.request.method,
                  r.request.url,
                  Number(r.time) || 0,
                  status,
                  failure
                    ? timedOut(failure)
                      ? "timeout"
                      : "transport"
                    : undefined,
                );
              }
            }
          } catch {
            /* Missing or malformed artifacts cannot establish a cause. */
          }
        }
      }
    }
    for (const child of suite.suites ?? []) await visit(child);
  }
  for (const suite of report.suites) await visit(suite);
}

export function parseReport(
  report: JSONReport,
  id: string,
  path: string,
  auth = false,
  steps: Step[] = [],
) {
  const pattern = new RegExp("(?:^|[^\\w-])" + id + "(?=$|[^\\w-])");
  const problems: string[] = [];
  let passed = 0;
  for (const error of report.errors || [])
    problems.push(error.message || "Playwright setup failed");
  function visit(suite: JSONReportSuite) {
    for (const spec of suite.specs) {
      const source = relative(root, resolve(report.config.rootDir, spec.file));
      if (source !== path || !pattern.test(spec.title)) continue;
      for (const test of spec.tests) {
        const last = test.results.at(-1);
        if (
          test.status === "expected" &&
          test.expectedStatus === "passed" &&
          last?.status === "passed"
        ) {
          if (
            auth &&
            !last.annotations?.some((a) => a.type === "ainella-authenticated")
          )
            problems.push(
              "Missing executed authentication assertion for " + id,
            );
          const missing = uncovered(steps, last.annotations ?? []);
          if (missing.length)
            problems.push(
              "Unverified expectations for " + id + ": " + missing.join("; "),
            );
          passed++;
          continue;
        }
        const result =
          test.results.find((r) => r.error || r.errors?.length) || last;
        const error = result?.error || result?.errors?.[0];
        if (auth && error?.message?.split("\n")[0].includes(otpMessage))
          throw new AuthStop(otpMessage, true);
        const where = error?.location || result?.errorLocation;
        const location = where
          ? where.file + ":" + where.line + ":" + where.column
          : source + ":" + spec.line;
        problems.push(
          [
            spec.title +
              " (" +
              (test.projectName || "default") +
              ", " +
              test.status +
              ")",
            location,
            error?.message ||
              "Expected a passing test, received " +
                (last?.status || "no result"),
          ].join("\n"),
        );
      }
    }
    suite.suites?.forEach(visit);
  }
  report.suites.forEach(visit);
  if (problems.length) throw Error(diagnostic(problems.join("\n\n")));
  if (!passed)
    throw Error(
      "No passing test with scenario ID " +
        id +
        " in " +
        path +
        ". Check the link and title.",
    );
  return passed + " passed for " + id + " in " + path;
}

export async function runPlaywright(
  path: string,
  id: string,
  signal: AbortSignal,
  environment: Record<string, string | undefined>,
  evidence: Evidence,
  auth = false,
  steps: Step[] = [],
) {
  const output = resolve(data, randomUUID() + ".json");
  try {
    let commandError: unknown;
    try {
      await run(
        "./node_modules/.bin/playwright",
        [
          "test",
          path.replaceAll(".", "\\.") + "$",
          "--grep",
          "(?:^|[^\\w-])" + id + "(?=$|[^\\w-])",
          "--forbid-only",
          ...(auth ? ["--retries=0", "--max-failures=1"] : []),
          steps.some((s) => s.expected)
            ? "--reporter=" +
              resolve(import.meta.dirname, "expectations.cjs") +
              ",json"
            : "--reporter=json",
        ],
        signal,
        root,
        { ...environment, PLAYWRIGHT_JSON_OUTPUT_FILE: output },
      );
    } catch (e) {
      signal.throwIfAborted();
      commandError = e;
    }
    let report: JSONReport;
    try {
      report = JSON.parse(await readFile(output, "utf8"));
    } catch {
      throw Error("Missing or unreadable Playwright JSON report");
    }
    if (commandError) await collectFailure(report, id, path, evidence);
    const summary = parseReport(report, id, path, auth, steps);
    if (commandError) throw Error("Playwright exited unsuccessfully");
    return summary;
  } finally {
    await unlink(output).catch(() => {});
  }
}

export const credentialGuidance =
  "Use {{credentials.username}} and {{credentials.password}} only in interactive fill or API calls. Generated TypeScript must never type literal placeholders. The runner injects the selected credentials.yaml profile as process.env.QA_USERNAME and process.env.QA_PASSWORD for the Playwright child process only. Read these values at runtime, check both exist before use, then pass the variables to fill(). For an observed static OTP step, check process.env.QA_OTP exists, fill it once on the observed verification screen and click Verify once only if needed. Never resend or retry. Wait for positive authentication evidence. Never print credentials or add them to .env.";
export function validateSource(source: string) {
  if (/\{\{\s*(credentials\.(?:username|password|OTP)|QA_\w+)\s*\}\}/i.test(source))
    throw Error(credentialGuidance);
  const flat = source.replace(/\\\//g, "/");
  if (
    /toHaveURL\(\s*[^)]*?(?:https?:\/\/|wss?:\/\/)/i.test(flat) ||
    /toHaveURL\(\s*["'`]\s*\/\//i.test(flat)
  )
    throw Error(urlGuidance);
}

export class AttemptLimits {
  private previous = "";
  private browserCount = 0;
  private lastFailure = new Map<string, string>();
  private verified = new Set<string>();
  browser(key: string) {
    this.browserCount = key === this.previous ? this.browserCount + 1 : 1;
    this.previous = key;
    if (this.browserCount > 3)
      throw new LimitError("Stopped after three identical browser actions.");
  }
  verify(fingerprint: string) {
    if (this.verified.has(fingerprint))
      throw new LimitError(
        "Verification already ran on this code. Change the implementation before retrying.",
      );
    if (this.verified.size >= 4)
      throw new LimitError("Three repair attempts exhausted.");
    this.verified.add(fingerprint);
  }
  failed(operation: string, message: string) {
    // An interaction timeout is transient: the same action may succeed on the next
    // attempt, so counting it as a repeated failure turns a slow page into a dead
    // end. A verification timeout stays repeat-countable: a hanging test is real.
    if (operation !== "verify" && /\btimed?\s*out\b|timeout/i.test(message))
      return;
    const key = message
      .replace(/\b\d+(?:\.\d+)?\s*(?:ms|seconds)\b/g, "<duration>")
      .replace(/:\d+:\d+/g, ":location");
    const repeated = this.lastFailure.get(operation) === key;
    this.lastFailure.set(operation, key);
    if (repeated) return "REPEATED_FAILURE" as const;
    if (operation === "verify" && this.verified.size >= 4)
      return "ATTEMPT_LIMIT" as const;
  }
  succeeded(operation: string) {
    this.lastFailure.delete(operation);
  }
}
export class LimitError extends Error {}
