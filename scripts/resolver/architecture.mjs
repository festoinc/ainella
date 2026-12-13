#!/usr/bin/env node
// File an architecture-review report from a clean cycle.
//
// The architect worker writes $CYCLE/architecture.json:
//   {
//     "verdict": "PASS" | "FAIL",
//     "summary": "one line",
//     "categories": ["duplication", "missing-shared-helper", ...],   // stable slugs
//     "findings": [ { "category": "duplication", "location": "tests/ui/x.spec.ts:12",
//                     "detail": "...", "recommendation": "..." } ],
//     "reviewPath": "$CYCLE/architecture-review.md"
//   }
//
// This script turns it into the same envelope the resolver reporter understands and
// calls report.mjs, so GitHub filing and dedupe behave exactly like a failed step.
// The fingerprint is derived from the sorted category set: the same architectural
// defect in later cycles comments on the existing issue instead of filing a duplicate.
//
// Usage: node scripts/resolver/architecture.mjs <architecture.json> [--dry-run]

import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

const file = process.argv[2];
const dryRun = process.argv.includes("--dry-run");
if (!file) {
  console.error("usage: architecture.mjs <architecture.json> [--dry-run]");
  process.exit(2);
}
const report = JSON.parse(readFileSync(file, "utf8"));
const verdict = String(report.verdict || "").toUpperCase();
if (verdict === "PASS") {
  console.log("architecture: PASS, nothing to file");
  process.exit(0);
}
const categories = [...new Set(report.categories ?? [])]
  .filter((c) => typeof c === "string" && c.trim())
  .sort();
if (!categories.length) {
  console.error("architecture: FAIL without categories; cannot fingerprint");
  process.exit(2);
}
const fingerprint = createHash("sha256")
  .update(["architecture-review", ...categories].join("|"))
  .digest("hex")
  .slice(0, 16);

const findings = (report.findings ?? []).map((f) => ({
  category: f.category,
  location: f.location,
  detail: f.detail,
  recommendation: f.recommendation,
}));

const envelope = {
  fingerprint,
  classification: {
    owner: "internal",
    hint:
      "Architectural review of generated tests: reuse fixtures, shared sign-in helper and page templates; remove duplicated flows. " +
      (report.summary ?? ""),
  },
  envelope: {
    job: {
      id: "architecture-review",
      tool: "architecture_review",
      status: "failed",
      result: "failed",
      problem: {
        code: "ARCHITECTURE_REVIEW",
        phase: "review",
        message: report.summary ?? "Generated tests fail the architectural review.",
        nextAction:
          "Fix the generator or the prompt so new tests reuse fixtures, helpers and templates.",
        retryable: false,
      },
      error: report.summary ?? "Architectural review failed.",
      args: { objective: "Architectural review of generated tests" },
    },
    events: findings.map((f, i) => ({
      seq: i + 1,
      kind: "finding",
      category: f.category,
      message: [f.location, f.detail, f.recommendation].filter(Boolean).join(" — "),
    })),
    network: [],
    changes: { pendingPaths: [], savedIds: [], previews: [], actions: [] },
    context: {
      report: report.reviewPath ?? null,
      categories,
      verdict,
      findings: findings.length,
    },
  },
};

const out = join(dirname(file), "architecture-envelope.json");
writeFileSync(out, JSON.stringify(envelope, null, 1));
console.log(`architecture: ${categories.join(",")} -> ${out}`);
if (dryRun) {
  execFileSync(process.execPath, [join(dirname(file), "..", "..", "scripts", "resolver", "report.mjs"), out, "--dry-run"], {
    stdio: "inherit",
  });
} else {
  execFileSync(process.execPath, [join(dirname(file), "..", "..", "scripts", "resolver", "report.mjs"), out], {
    stdio: "inherit",
  });
}
