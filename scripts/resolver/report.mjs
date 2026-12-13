#!/usr/bin/env node
// Internal resolver reporter.
//
// Reads a job_diagnose envelope (JSON on stdin or a file path argument) and
// files it where the classification says it belongs:
//   owner=internal (Ainella fix) -> GitHub issue in the Ainella repository
//   owner=target  (app problem)  -> Jira ticket
//   owner=setup   (project data) -> no ticket; print the failing comment
//
// Issues are deduplicated by the envelope fingerprint, so many users hitting the
// same defect produce one issue with extra context instead of duplicates.
//
// Usage: node resolve/report.mjs <envelope.json> [--dry-run]
// Env:   GITHUB_REPO (default festoinc/ainella), GH_LABEL (default auto-resolver)
//        JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_PROJECT_KEY, JIRA_ISSUE_TYPE

import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const file = process.argv[2];
const dryRun = process.argv.includes("--dry-run");
if (!file) {
  console.error("usage: report.mjs <envelope.json> [--dry-run]");
  process.exit(2);
}
const report = JSON.parse(readFileSync(file, "utf8"));
const envelope = report.envelope ?? report;
const job = envelope.job ?? {};
const fingerprint = report.fingerprint ?? "unknown";
const classification =
  report.classification ?? { owner: "unknown", hint: "Inspect the envelope." };
const repo = process.env.GITHUB_REPO || "festoinc/ainella";
const label = process.env.GH_LABEL || "auto-resolver";

const headline =
  job.problem?.message ||
  String(job.error || "no error text").split("\n")[0];
const title = [
  "[resolver]",
  job.tool,
  job.problem?.code || job.result || job.status,
  "-",
  headline.slice(0, 110),
].join(" ");

function section(name, value) {
  if (value === undefined || value === null || value === "") return "";
  return `\n### ${name}\n\n${typeof value === "string" ? value : "```json\n" + JSON.stringify(value, null, 2) + "\n```"}\n`;
}

const body = [
  `<!-- resolver-fingerprint: ${fingerprint} -->`,
  `Classification: **${classification.owner}** — ${classification.hint}`,
  `Fingerprint: \`${fingerprint}\``,
  section("Job", job),
  section("Event tail", envelope.events),
  section("Network summaries", envelope.network),
  section("Pending changes", envelope.changes),
  section("Project and scenarios", envelope.context),
  "\n---\nFiled automatically by the Ainella internal resolver.",
].join("\n");

function gh(args, input) {
  return execFileSync("gh", args, {
    input,
    encoding: "utf8",
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
  }).trim();
}

function existingIssue() {
  try {
    // Do not depend on the search index: it lags behind issue creation and does
    // not index HTML comments, so back-to-back reports would file duplicates.
    // Read the labelled issues and match the fingerprint in the body instead.
    const found = JSON.parse(
      gh([
        "issue",
        "list",
        "--repo",
        repo,
        "--state",
        "all",
        "--label",
        label,
        "--json",
        "number,state,body",
        "--limit",
        "200",
      ]),
    ).filter((issue) => String(issue.body || "").includes(fingerprint));
    // Prefer the open canonical issue over a closed duplicate.
    return (found.find((issue) => issue.state === "OPEN") ?? found[0]) ?? null;
  } catch {
    return null;
  }
}

function fileGithub() {
  const existing = existingIssue();
  if (existing) {
    console.log(`dedupe: issue #${existing.number} already reports ${fingerprint}`);
    if (!dryRun)
      gh(["issue", "comment", String(existing.number), "--repo", repo, "--body-file", "-"], body);
    return { kind: "github", action: "commented", number: existing.number };
  }
  if (dryRun) {
    console.log(`[dry-run] gh issue create --repo ${repo} --title ${JSON.stringify(title)} --label ${label}\n`);
    console.log(body);
    return { kind: "github", action: "would-create" };
  }
  const url = gh([
    "issue",
    "create",
    "--repo",
    repo,
    "--title",
    title,
    "--body-file",
    "-",
    "--label",
    label,
  ], body);
  console.log(`github: ${url}`);
  return { kind: "github", action: "created", url };
}

function fileJira() {
  const { JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_PROJECT_KEY } = process.env;
  if (!JIRA_BASE_URL || !JIRA_EMAIL || !JIRA_API_TOKEN || !JIRA_PROJECT_KEY) {
    const draft = file.replace(/\.json$/, "") + ".jira-draft.md";
    writeFileSync(draft, `# ${title}\n${body}`);
    console.log(`jira: credentials not configured, wrote ${draft}`);
    return { kind: "jira", action: "draft", path: draft };
  }
  if (dryRun) {
    console.log(`[dry-run] jira ${JIRA_BASE_URL} project ${JIRA_PROJECT_KEY}: ${title}`);
    return { kind: "jira", action: "would-create" };
  }
  const auth = Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString("base64");
  const res = execFileSync(
    "curl",
    [
      "-fsS",
      "-X",
      "POST",
      `${JIRA_BASE_URL.replace(/\/$/, "")}/rest/api/3/issue`,
      "-H",
      "Authorization: Basic " + auth,
      "-H",
      "Content-Type: application/json",
      "-d",
      JSON.stringify({
        fields: {
          project: { key: JIRA_PROJECT_KEY },
          summary: title,
          issuetype: { name: process.env.JIRA_ISSUE_TYPE || "Bug" },
          description: {
            type: "doc",
            version: 1,
            content: [
              {
                type: "codeBlock",
                attrs: { language: "markdown" },
                content: [{ type: "text", text: body.slice(0, 30000) }],
              },
            ],
          },
        },
      }),
    ],
    { encoding: "utf8" },
  );
  const key = JSON.parse(res).key;
  console.log(`jira: ${key}`);
  return { kind: "jira", action: "created", key };
}

if (classification.owner === "unknown") {
  const draft = file.replace(/\.json$/, "") + ".resolver-draft.md";
  writeFileSync(draft, `# ${title}\n${body}`);
  console.log(`unknown owner — resolver must classify before filing; draft at ${draft}`);
  process.exit(0);
}
if (classification.owner === "setup") {
  console.log(
    `setup failure — do not file a ticket.\nFailing action: ${job.tool} ${job.args?.id ?? ""}\nReason: ${job.error}`,
  );
  process.exit(0);
}
const filed = classification.owner === "target" ? fileJira() : fileGithub();
console.log(JSON.stringify(filed));
