import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { relative, resolve } from "node:path";
import type { JSONReport, JSONReportSuite } from "@playwright/test/reporter";
import { clean, data, root, run } from "./core.ts";

export function diagnostic(text: string) {
  return clean(stripVTControlCharacters(text))
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/g, "$1")
    .trim()
    .slice(0, 3500);
}

export function parseReport(report: JSONReport, id: string, path: string) {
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
          passed++;
          continue;
        }
        const result =
          test.results.find((r) => r.error || r.errors?.length) || last;
        const error = result?.error || result?.errors?.[0];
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
          "--reporter=json",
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
      throw (
        commandError || Error("Missing or unreadable Playwright JSON report")
      );
    }
    const summary = parseReport(report, id, path);
    if (commandError) throw commandError;
    return summary;
  } finally {
    await unlink(output).catch(() => {});
  }
}

export const credentialGuidance =
  "Use {{credentials.username}} and {{credentials.password}} only in interactive fill or API calls. Generated TypeScript must never type literal placeholders. The runner injects the selected credentials.yaml profile as process.env.QA_USERNAME and process.env.QA_PASSWORD for the Playwright child process only. Read these values at runtime, check both exist before use, then pass the variables to fill(). Never print them or add credentials to .env.";
export function validateSource(source: string) {
  if (/\{\{\s*(credentials\.(?:username|password)|QA_\w+)\s*\}\}/i.test(source))
    throw Error(credentialGuidance);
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
    const key = message
      .replace(/\b\d+(?:\.\d+)?\s*(?:ms|seconds)\b/g, "<duration>")
      .replace(/:\d+:\d+/g, ":location");
    const repeated = this.lastFailure.get(operation) === key;
    this.lastFailure.set(operation, key);
    if (repeated) return "Same " + operation + " failure twice. " + message;
    if (operation === "verify" && this.verified.size >= 4)
      return "Three repair attempts exhausted. " + message;
  }
  succeeded(operation: string) {
    this.lastFailure.delete(operation);
  }
}
export class LimitError extends Error {}
