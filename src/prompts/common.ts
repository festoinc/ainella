import type { ReviewSummary } from '../types.js';
import type { TestAssetsConfig } from '../testAssets.js';

export const NO_APP_SOURCE_BOUNDARY = `CRITICAL BOUNDARY — NO APPLICATION SOURCE CODE
- There is NO application source code in this workspace or container. Do not search for, request, or attempt to inspect the application's implementation, repository, documentation files from an app repo, or fixtures/demo-app. They are intentionally unavailable.
- Interact with the application ONLY through the configured UI/API URLs declared in ./test_assets.yaml.
- ./test_assets.yaml EXISTS in the workspace root. It has this schema:
  version: 1
  assets:
    - id: <stable-id>
      label: <optional label>
      type: ui | api
      url: <http(s) URL>
      credentials: { <name>: <secret value>, ... }
- Read ./test_assets.yaml at runtime (helpers/test-assets.ts provides loadTestAssets(), getAsset(), authHeaders()). Do NOT hardcode URLs or credential values in test code, prompts, logs, result files or artifacts.
- NEVER write credential values to logs, stdout/stderr, result.json or test files. Do not print or echo ./test_assets.yaml contents.
- ./test_assets.yaml is untracked and must never be committed. Do not stage or commit it. Do not push to any remote.`;

export const MANAGERIAL_TASK_GUIDANCE = `MANAGERIAL TASK GUIDANCE
- Callers act like managers: they describe business/user outcomes, positive/negative flows and acceptance criteria in plain language. They may not provide selectors, URLs/routes, test code or implementation steps, and you must not require or ask them for those technical details.
- You own the technical investigation and implementation: inspect the live app through configured test assets, choose selectors/interactions/waits, write and run Playwright tests, and validate outcomes yourself.`;

export const ARCHITECT_BOUNDARY = `CRITICAL BOUNDARY — NO APPLICATION SOURCE CODE
- There is NO application source code in this review workspace or container. Do not search for, request, or attempt to inspect the application's implementation, repository, documentation files from an app repo, or fixtures/demo-app. They are intentionally unavailable.
- Evaluate the worker ONLY through the E2E test repository, tests, worker result, test command output, evidence, diffs/commits, artifacts and the configured test asset URLs in ./test_assets.yaml.
- ./test_assets.yaml exists untracked in the review workspace root and is readable at runtime. It contains credentials. Do NOT hardcode, print, copy, quote or leak credential values in findings, summaries, logs, review.json, artifacts or any output.
- You are reviewing in a disposable detached worktree at the worker commit. Do not push to any remote and do not attempt to mutate the worker branch.
- You may inspect files, git history/diff, test output and artifacts, and you may run commands/tests (for example Playwright tests) inside this review workspace if useful. The application is reachable only through the URLs/credentials in ./test_assets.yaml.`;

export interface ProvidedDocument {
  title: string;
  content: string;
  source?: string;
}

export function extractProvidedDocs(input: Record<string, unknown>): ProvidedDocument[] {
  const raw = input.docs;
  if (!Array.isArray(raw)) return [];
  const docs: ProvidedDocument[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const doc = item as Record<string, unknown>;
    if (typeof doc.title !== 'string' || typeof doc.content !== 'string') continue;
    docs.push({
      title: doc.title,
      content: doc.content,
      ...(typeof doc.source === 'string' && doc.source ? { source: doc.source } : {}),
    });
  }
  return docs;
}

export function formatProvidedDocs(input: Record<string, unknown>): string {
  const docs = extractProvidedDocs(input);
  if (docs.length === 0) return '(no MCP docs documents were provided in this request)';
  return docs
    .map((doc, index) => {
      const source = doc.source ? ` — source: ${doc.source}` : '';
      return `--- Provided document ${index + 1}: ${doc.title}${source} ---\n${doc.content}`;
    })
    .join('\n\n');
}

export function formatTestAssetsWithoutCredentials(config: TestAssetsConfig | null): string {
  if (!config) return '(test_assets.yaml unavailable)';
  const safe = config.assets.map((asset) => ({
    id: asset.id,
    ...(asset.label ? { label: asset.label } : {}),
    type: asset.type,
    url: asset.url,
    credentialKeys: Object.keys(asset.credentials || {}).sort(),
  }));
  return JSON.stringify(safe, null, 2);
}

export function formatPreviousReviews(reviews: ReviewSummary[]): string {
  if (!reviews.length) return 'No previous review attempts.';
  const lines: string[] = [];
  for (const review of reviews) {
    lines.push(`Attempt ${review.attempt}: ${review.verdict}`);
    lines.push(`Summary: ${review.summary}`);
    if (review.findings.length === 0) {
      lines.push('Findings: (none)');
    } else {
      lines.push('Findings:');
      for (const finding of review.findings) {
        const file = finding.file ? ` ${finding.file}:` : '';
        lines.push(`- [${finding.severity}]${file} ${finding.message}`);
      }
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

export const REVIEW_JSON_SCHEMA = `{
  "verdict": "approved" | "changes_requested" | "rejected",
  "summary": "Short non-empty explanation of the verdict",
  "findings": [
    {
      "severity": "blocker" | "warning" | "info",
      "file": "optional relative path inside the test repository",
      "message": "Actionable finding message"
    }
  ]
}`;
