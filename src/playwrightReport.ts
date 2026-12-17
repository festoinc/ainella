import path from 'node:path';

export type PlaywrightTestStatus = 'passed' | 'failed' | 'skipped';

export interface ParsedTestResult {
  testFile: string;
  testName: string;
  status: PlaywrightTestStatus;
}

export interface PlaywrightReportSummary {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number | null;
}

export interface PlaywrightReportParseResult {
  results: ParsedTestResult[];
  summary: PlaywrightReportSummary;
  errors: string[];
}

export class PlaywrightReportParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlaywrightReportParseError';
  }
}

export function mapPlaywrightStatus(raw: unknown): PlaywrightTestStatus | null {
  if (typeof raw !== 'string') return null;
  switch (raw.toLowerCase()) {
    case 'passed':
    case 'expected':
      return 'passed';
    case 'failed':
    case 'unexpected':
    case 'timedout':
    case 'timed_out':
    case 'interrupted':
    case 'flaky':
      return 'failed';
    case 'skipped':
    case 'notrun':
    case 'not_run':
      return 'skipped';
    default:
      return null;
  }
}

export function normalizeTestFile(file: unknown, workspacePath?: string): string {
  if (typeof file !== 'string') return '';
  let normalized = file.trim().replace(/\\/g, '/');
  if (!normalized) return '';
  if (workspacePath) {
    const root = String(workspacePath).replace(/\\/g, '/').replace(/\/+$/, '');
    if (root) {
      if (normalized === root) return '';
      if (normalized.startsWith(`${root}/`)) {
        normalized = normalized.slice(root.length + 1);
      }
    }
  }
  normalized = normalized.replace(/^\.\/+/, '');
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/')) {
    const lower = normalized.toLowerCase();
    const marker = '/tests/';
    const idx = lower.lastIndexOf(marker);
    if (idx >= 0) {
      normalized = normalized.slice(idx + 1);
    } else {
      normalized = normalized.replace(/^[A-Za-z]:\//, '').replace(/^\/+/, '');
    }
  }
  normalized = path.posix.normalize(normalized);
  while (normalized.startsWith('../')) normalized = normalized.slice(3);
  normalized = normalized.replace(/^\/+/, '');
  if (!normalized || normalized === '.' || normalized === '..') return '';
  return normalized;
}

function aggregateStatus(
  current: PlaywrightTestStatus | undefined,
  next: PlaywrightTestStatus,
): PlaywrightTestStatus {
  if (current === 'failed' || next === 'failed') return 'failed';
  if (current === 'passed' || next === 'passed') return 'passed';
  return 'skipped';
}

function safeErrorMessages(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object') return [];
  const messages: string[] = [];
  const record = raw as Record<string, unknown>;
  if (Array.isArray(record.errors)) {
    for (const item of record.errors) {
      if (item && typeof item === 'object') {
        const message = (item as Record<string, unknown>).message;
        if (typeof message === 'string' && message.trim()) messages.push(message);
      }
    }
  }
  if (record.error && typeof record.error === 'object') {
    const message = (record.error as Record<string, unknown>).message;
    if (typeof message === 'string' && message.trim()) messages.push(message);
  } else if (typeof record.error === 'string' && record.error.trim()) {
    messages.push(record.error);
  }
  return messages;
}

function boundText(text: string, max = 500): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

export interface ParsePlaywrightReportOptions {
  workspacePath?: string;
}

function resolveReportRootPrefix(
  report: Record<string, unknown>,
  workspacePath?: string,
): string {
  if (!workspacePath) return '';
  const config =
    report.config && typeof report.config === 'object' && !Array.isArray(report.config)
      ? (report.config as Record<string, unknown>)
      : null;
  if (!config || typeof config.rootDir !== 'string' || !config.rootDir.trim()) return '';
  const absWorkspace = path.resolve(workspacePath);
  const absRoot = path.isAbsolute(config.rootDir)
    ? path.resolve(config.rootDir)
    : path.resolve(absWorkspace, config.rootDir);
  const rel = path.relative(absWorkspace, absRoot).replace(/\\/g, '/');
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return '';
  return rel.replace(/\/+$/, '');
}

function normalizeReportFile(
  file: unknown,
  rootPrefix: string,
  workspacePath?: string,
): string {
  if (typeof file !== 'string') return '';
  const raw = file.trim().replace(/\\/g, '/');
  if (!raw) return '';
  const isAbsolute = raw.startsWith('/') || /^[A-Za-z]:\//.test(raw);
  let candidate = raw;
  if (!isAbsolute && rootPrefix) {
    const cleaned = raw.replace(/^\.\/+/, '');
    candidate =
      cleaned === rootPrefix || cleaned.startsWith(`${rootPrefix}/`)
        ? cleaned
        : `${rootPrefix}/${cleaned}`;
  }
  return normalizeTestFile(candidate, workspacePath);
}

export function parsePlaywrightReport(
  raw: unknown,
  options: ParsePlaywrightReportOptions = {},
): PlaywrightReportParseResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PlaywrightReportParseError('Playwright JSON report must be a JSON object');
  }
  const report = raw as Record<string, unknown>;
  if (!Array.isArray(report.suites)) {
    throw new PlaywrightReportParseError('Playwright JSON report is missing a suites array');
  }
  const rootPrefix = resolveReportRootPrefix(report, options.workspacePath);

  const statusByKey = new Map<string, PlaywrightTestStatus>();
  const errors: string[] = [];
  const seenErrors = new Set<string>();
  const addError = (message: string) => {
    const bounded = boundText(message);
    if (!bounded || seenErrors.has(bounded) || errors.length >= 20) return;
    seenErrors.add(bounded);
    errors.push(bounded);
  };

  if (Array.isArray(report.errors)) {
    for (const item of report.errors) {
      if (item && typeof item === 'object') {
        const message = (item as Record<string, unknown>).message;
        if (typeof message === 'string' && message.trim()) addError(message);
      } else if (typeof item === 'string' && item.trim()) {
        addError(item);
      }
    }
  }

  const visitSuite = (suite: unknown, inheritedFile?: string) => {
    if (!suite || typeof suite !== 'object' || Array.isArray(suite)) return;
    const record = suite as Record<string, unknown>;
    const suiteFile =
      typeof record.file === 'string' && record.file.trim()
        ? record.file
        : inheritedFile;

    if (Array.isArray(record.specs)) {
      for (const rawSpec of record.specs) {
        if (!rawSpec || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) continue;
        const spec = rawSpec as Record<string, unknown>;
        const title = typeof spec.title === 'string' ? spec.title : '';
        if (!title.trim()) continue;
        const file = typeof spec.file === 'string' && spec.file.trim() ? spec.file : suiteFile;
        const normalizedFile = normalizeReportFile(file, rootPrefix, options.workspacePath);
        if (!normalizedFile) continue;
        if (!Array.isArray(spec.tests)) continue;

        for (const rawTest of spec.tests) {
          if (!rawTest || typeof rawTest !== 'object' || Array.isArray(rawTest)) continue;
          const test = rawTest as Record<string, unknown>;
          const outcomes: PlaywrightTestStatus[] = [];
          const testStatus = mapPlaywrightStatus(test.status);
          if (testStatus) outcomes.push(testStatus);

          const resultList = Array.isArray(test.results) ? test.results : [];
          for (const rawResult of resultList) {
            if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) continue;
            const result = rawResult as Record<string, unknown>;
            const mapped = mapPlaywrightStatus(result.status);
            if (mapped) outcomes.push(mapped);
            const resultErrors = safeErrorMessages(result);
            if (resultErrors.length > 0 && (mapped === 'failed' || mapped === null)) {
              for (const message of resultErrors) addError(message);
            }
          }
          if (outcomes.length === 0) continue;
          let entryStatus: PlaywrightTestStatus = outcomes[0];
          for (let i = 1; i < outcomes.length; i += 1) {
            entryStatus = aggregateStatus(entryStatus, outcomes[i]);
          }
          const key = `${normalizedFile}\u0000${title}`;
          const previous = statusByKey.get(key);
          statusByKey.set(
            key,
            previous === undefined ? entryStatus : aggregateStatus(previous, entryStatus),
          );
        }
      }
    }
    if (Array.isArray(record.suites)) {
      for (const child of record.suites) visitSuite(child, suiteFile);
    }
  };

  for (const suite of report.suites) visitSuite(suite);

  const results: ParsedTestResult[] = [];
  for (const [key, status] of statusByKey.entries()) {
    const separator = key.indexOf('\u0000');
    results.push({
      testFile: key.slice(0, separator),
      testName: key.slice(separator + 1),
      status,
    });
  }

  const stats =
    report.stats && typeof report.stats === 'object' && !Array.isArray(report.stats)
      ? (report.stats as Record<string, unknown>)
      : {};
  const durationMs = typeof stats.duration === 'number' ? stats.duration : null;

  return {
    results,
    summary: {
      total: results.length,
      passed: results.filter((result) => result.status === 'passed').length,
      failed: results.filter((result) => result.status === 'failed').length,
      skipped: results.filter((result) => result.status === 'skipped').length,
      durationMs,
    },
    errors,
  };
}

export function parsePlaywrightReportText(
  text: string,
  options: ParsePlaywrightReportOptions = {},
): PlaywrightReportParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new PlaywrightReportParseError(
      `Playwright JSON report is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parsePlaywrightReport(raw, options);
}
