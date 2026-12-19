import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { AppError } from './errors.js';
import { logger } from './logger.js';
import { decodeCursor, encodeCursor } from './pagination.js';
import type {
  ArtifactInput,
  CoverageStatus,
  DeliveryMode,
  DeliveryStatus,
  ProjectConfig,
  ProjectRecord,
  RequestKind,
  RequestRecord,
  RequestStatus,
  ReviewFinding,
  ReviewOutput,
  ScenarioDraft,
  ScenarioMode,
  ScenarioRecord,
  WorkerContext,
  WorkerOutput,
} from './types.js';

export type Db = Database.Database;

export function nowIso(): string {
  return new Date().toISOString();
}

export function makeId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

// ---------------------------------------------------------------------------
// Generic key-value settings (schema v7+)
// ---------------------------------------------------------------------------

export interface SettingRecord {
  key: string;
  valueJson: string;
  updatedAt: string;
}

export function getSetting(db: Db, key: string): SettingRecord | null {
  const row = db
    .prepare('SELECT key, value_json, updated_at FROM settings WHERE key = ?')
    .get(key) as { key: string; value_json: string; updated_at: string } | undefined;
  if (!row) return null;
  return { key: row.key, valueJson: row.value_json, updatedAt: row.updated_at };
}

export function setSetting(db: Db, key: string, value: unknown): void {
  const now = nowIso();
  db.prepare(
    `INSERT INTO settings (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), now);
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description_json TEXT NOT NULL DEFAULT '{}',
  description_md TEXT NOT NULL DEFAULT '',
  description_updated_at TEXT,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  mode TEXT,
  status TEXT NOT NULL,
  input_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT,
  review_json TEXT,
  error TEXT,
  attempt INTEGER NOT NULL DEFAULT 1,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  branch TEXT,
  workspace_path TEXT,
  commit_sha TEXT,
  delivery_mode TEXT,
  delivery_status TEXT NOT NULL DEFAULT 'pending',
  delivery_target_branch TEXT,
  delivery_remote TEXT,
  delivered_commit_sha TEXT,
  delivered_at TEXT,
  delivery_error TEXT,
  idempotency_key TEXT,
  idempotency_tool TEXT,
  idempotency_hash TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  review_started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS request_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  message TEXT,
  data_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  verdict TEXT NOT NULL,
  summary TEXT NOT NULL,
  findings_json TEXT NOT NULL DEFAULT '[]',
  raw_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  request_id TEXT,
  project_id TEXT,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scenarios (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  mode TEXT NOT NULL,
  surface TEXT NOT NULL DEFAULT 'api',
  contract_json TEXT NOT NULL DEFAULT '{}',
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  open_questions_json TEXT NOT NULL DEFAULT '[]',
  source_request_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scenario_tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scenario_id TEXT NOT NULL REFERENCES scenarios(id) ON DELETE CASCADE,
  test_file TEXT NOT NULL,
  test_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(scenario_id, test_file, test_name)
);

CREATE TABLE IF NOT EXISTS test_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  request_id TEXT,
  command TEXT NOT NULL,
  status TEXT NOT NULL,
  exit_code INTEGER NOT NULL,
  output TEXT NOT NULL DEFAULT '',
  stderr TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS test_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  test_run_id TEXT NOT NULL REFERENCES test_runs(id) ON DELETE CASCADE,
  scenario_id TEXT,
  test_file TEXT NOT NULL,
  test_name TEXT NOT NULL,
  status TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status, created_at);
CREATE INDEX IF NOT EXISTS idx_requests_project ON requests(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_scenarios_project ON scenarios(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_test_runs_project ON test_runs(project_id, finished_at);
CREATE INDEX IF NOT EXISTS idx_test_results_run ON test_results(test_run_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export function openReadOnlyDb(dbPath: string): Db {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  db.pragma('query_only = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}

/**
 * Current schema version stored in SQLite `PRAGMA user_version`. All schema
 * upgrades are forward-only; rollback policy is restoring the pre-migration
 * snapshot created automatically before pending migrations are applied.
 */
export const CURRENT_SCHEMA_VERSION = 8;

export const SCHEMA_VERSION_HISTORY: ReadonlyArray<{ version: number; name: string }> = [
  { version: 1, name: 'base_schema' },
  { version: 2, name: 'project_description_latest_and_drop_versions' },
  { version: 3, name: 'scenario_surface_and_request_workspace_commit' },
  { version: 4, name: 'request_delivery_metadata' },
  { version: 5, name: 'request_idempotency' },
  { version: 6, name: 'test_run_stderr_duration' },
  { version: 7, name: 'settings_key_value' },
  { version: 8, name: 'project_description_update_rename' },
];

export interface SchemaMigrationEvent {
  event: 'schema_migrated';
  fromVersion: number;
  toVersion: number;
  backupPath: string;
  steps: string[];
  timestamp: string;
}

export interface OpenDbOptions {
  /** Directory for automatic pre-migration SQLite snapshots (default env BACKUP_DIR or dirname(dbPath)/backups). */
  backupDir?: string;
  /** Number of pre-migration snapshots to retain (default env MIGRATION_BACKUP_RETENTION or 5). */
  backupRetention?: number;
  /** Optional callback for tests/operational telemetry. */
  onMigrationEvent?: (event: SchemaMigrationEvent) => void;
  /** Internal deterministic clock override for tests. */
  now?: () => Date;
}

export function getSchemaVersion(db: Db): number {
  const value = db.pragma('user_version', { simple: true });
  return Number(value) || 0;
}

function positiveRetention(value: unknown, fallback: number, label: string): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ${label} '${String(value)}': expected a positive integer`);
  }
  return parsed;
}

function tableColumns(db: Db, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function ensureColumn(db: Db, table: string, column: string, ddl: string): void {
  const columns = tableColumns(db, table);
  if (!columns.has(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

const IDEMPOTENCY_INDEX_SQL = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_requests_idempotency
  ON requests(project_id, idempotency_tool, idempotency_key)
  WHERE idempotency_key IS NOT NULL
`;

const SCHEMA_MIGRATION_STEPS: Array<{ version: number; name: string; up: (db: Db) => void }> = [
  {
    version: 1,
    name: 'base_schema',
    up: (db) => {
      db.exec(SCHEMA);
    },
  },
  {
    version: 2,
    name: 'project_description_latest_and_drop_versions',
    up: (db) => {
      ensureColumn(db, 'projects', 'description_json', "description_json TEXT NOT NULL DEFAULT '{}'");
      ensureColumn(db, 'projects', 'description_updated_at', 'description_updated_at TEXT');
      migrateProjectDescriptionVersions(db);
    },
  },
  {
    version: 3,
    name: 'scenario_surface_and_request_workspace_commit',
    up: (db) => {
      ensureColumn(db, 'scenarios', 'surface', "surface TEXT NOT NULL DEFAULT 'api'");
      ensureColumn(db, 'requests', 'workspace_path', 'workspace_path TEXT');
      ensureColumn(db, 'requests', 'commit_sha', 'commit_sha TEXT');
    },
  },
  {
    version: 4,
    name: 'request_delivery_metadata',
    up: (db) => {
      ensureColumn(db, 'requests', 'delivery_mode', 'delivery_mode TEXT');
      ensureColumn(db, 'requests', 'delivery_status', "delivery_status TEXT NOT NULL DEFAULT 'pending'");
      ensureColumn(db, 'requests', 'delivery_target_branch', 'delivery_target_branch TEXT');
      ensureColumn(db, 'requests', 'delivery_remote', 'delivery_remote TEXT');
      ensureColumn(db, 'requests', 'delivered_commit_sha', 'delivered_commit_sha TEXT');
      ensureColumn(db, 'requests', 'delivered_at', 'delivered_at TEXT');
      ensureColumn(db, 'requests', 'delivery_error', 'delivery_error TEXT');
    },
  },
  {
    version: 5,
    name: 'request_idempotency',
    up: (db) => {
      ensureColumn(db, 'requests', 'idempotency_key', 'idempotency_key TEXT');
      ensureColumn(db, 'requests', 'idempotency_tool', 'idempotency_tool TEXT');
      ensureColumn(db, 'requests', 'idempotency_hash', 'idempotency_hash TEXT');
      db.exec(IDEMPOTENCY_INDEX_SQL);
    },
  },
  {
    version: 6,
    name: 'test_run_stderr_duration',
    up: (db) => {
      ensureColumn(db, 'test_runs', 'stderr', "stderr TEXT NOT NULL DEFAULT ''");
      ensureColumn(db, 'test_runs', 'duration_ms', 'duration_ms INTEGER');
    },
  },
  {
    version: 7,
    name: 'settings_key_value',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 8,
    name: 'project_description_update_rename',
    up: (db) => {
      // Rename the historical request kind and align persisted idempotency tool
      // metadata so replay/conflict semantics keep working after the MCP tool rename.
      db.prepare(
        "UPDATE requests SET kind = 'update_project_description' WHERE kind = 'save_project_description'",
      ).run();
      const collidingRows = db
        .prepare(
          `SELECT r.id
           FROM requests r
           WHERE r.idempotency_tool = 'save_project_description'
             AND r.idempotency_key IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM requests other
               WHERE other.id <> r.id
                 AND other.project_id = r.project_id
                 AND other.idempotency_tool = 'update_project_description'
                 AND other.idempotency_key = r.idempotency_key
             )`,
        )
        .all() as Array<{ id: string }>;
      const clearIdempotency = db.prepare(
        `UPDATE requests
         SET idempotency_key = NULL, idempotency_tool = NULL, idempotency_hash = NULL
         WHERE id = ?`,
      );
      for (const row of collidingRows) clearIdempotency.run(row.id);
      db.prepare(
        "UPDATE requests SET idempotency_tool = 'update_project_description' WHERE idempotency_tool = 'save_project_description'",
      ).run();
    },
  },
];

function isFreshDatabase(db: Db): boolean {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .get() as { count: number };
  return Number(row.count) === 0;
}

function timestampForFilename(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.(\d{3})Z$/, '$1Z');
}

function verifySqliteSnapshot(snapshotPath: string): void {
  const snapshot = new Database(snapshotPath, { readonly: true, fileMustExist: true });
  try {
    const integrity = snapshot.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') {
      throw new Error(`snapshot integrity_check failed: ${String(integrity)}`);
    }
  } finally {
    snapshot.close();
  }
}

/** Create a consistent standalone SQLite snapshot from a live connection using VACUUM INTO. */
export function createSqliteSnapshotFromDb(db: Db, destinationPath: string): void {
  fs.mkdirSync(path.dirname(destinationPath), { recursive: true, mode: 0o700 });
  fs.rmSync(destinationPath, { force: true });
  try {
    db.prepare('VACUUM INTO ?').run(destinationPath);
    fs.chmodSync(destinationPath, 0o600);
    verifySqliteSnapshot(destinationPath);
  } catch (error) {
    fs.rmSync(destinationPath, { force: true });
    throw error;
  }
}

function pruneMigrationSnapshots(backupDir: string, retention: number): void {
  if (!fs.existsSync(backupDir)) return;
  const entries = fs
    .readdirSync(backupDir)
    .filter((name) => /^pre-migration-v\d+-to-v\d+-.+\.sqlite$/.test(name))
    .map((name) => ({
      name,
      fullPath: path.join(backupDir, name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const excess = entries.length - retention;
  for (let i = 0; i < excess; i += 1) {
    try {
      fs.rmSync(entries[i].fullPath, { force: true });
    } catch {
      // Best-effort retention pruning; never fail startup solely on old snapshot removal.
    }
  }
}

function resolveMigrationBackupDir(dbPath: string, options: OpenDbOptions): string {
  const fromOption = options.backupDir?.trim();
  if (fromOption) return fromOption;
  const fromEnv = (process.env.BACKUP_DIR || '').trim();
  if (fromEnv) return fromEnv;
  return path.join(path.dirname(dbPath), 'backups');
}

function resolveMigrationRetention(options: OpenDbOptions): number {
  if (options.backupRetention !== undefined) {
    return positiveRetention(options.backupRetention, 5, 'MIGRATION_BACKUP_RETENTION');
  }
  return positiveRetention(
    process.env.MIGRATION_BACKUP_RETENTION,
    5,
    'MIGRATION_BACKUP_RETENTION',
  );
}

export function openDb(dbPath: string, options: OpenDbOptions = {}): Db {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');

    const fresh = dbPath === ':memory:' || isFreshDatabase(db);
    if (fresh) {
      // New/empty databases initialize directly at the current schema version.
      db.exec(SCHEMA);
      db.exec(IDEMPOTENCY_INDEX_SQL);
      db.pragma(`user_version = ${CURRENT_SCHEMA_VERSION}`);
      return db;
    }

    const fromVersion = getSchemaVersion(db);
    if (fromVersion > CURRENT_SCHEMA_VERSION) {
      throw new Error(
        `Database schema version ${fromVersion} is newer than supported version ${CURRENT_SCHEMA_VERSION}; refusing to open to avoid corrupting data`,
      );
    }
    if (fromVersion === CURRENT_SCHEMA_VERSION) {
      return db;
    }

    const pendingSteps = SCHEMA_MIGRATION_STEPS.filter((step) => step.version > fromVersion).sort(
      (a, b) => a.version - b.version,
    );
    if (pendingSteps.length === 0) {
      db.pragma(`user_version = ${CURRENT_SCHEMA_VERSION}`);
      return db;
    }

    const backupDir = resolveMigrationBackupDir(dbPath, options);
    const retention = resolveMigrationRetention(options);
    const now = options.now?.() ?? new Date();
    const baseName = `pre-migration-v${fromVersion}-to-v${CURRENT_SCHEMA_VERSION}-${timestampForFilename(now)}`;
    let snapshotPath = path.join(backupDir, `${baseName}.sqlite`);
    let suffix = 1;
    while (fs.existsSync(snapshotPath)) {
      snapshotPath = path.join(backupDir, `${baseName}-${suffix}.sqlite`);
      suffix += 1;
    }

    try {
      createSqliteSnapshotFromDb(db, snapshotPath);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to create pre-migration snapshot before schema update v${fromVersion} -> v${CURRENT_SCHEMA_VERSION}; aborting startup before any schema changes: ${message}`,
      );
    }
    pruneMigrationSnapshots(backupDir, retention);

    const applied: string[] = [];
    const migrate = db.transaction(() => {
      for (const step of pendingSteps) {
        step.up(db);
        db.pragma(`user_version = ${step.version}`);
        applied.push(step.name);
      }
    });
    try {
      migrate();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Schema migration failed (v${fromVersion} -> v${CURRENT_SCHEMA_VERSION}); changes were rolled back. ` +
          `Restore the pre-migration snapshot if needed: ${snapshotPath}. Error: ${message}`,
      );
    }

    const event: SchemaMigrationEvent = {
      event: 'schema_migrated',
      fromVersion,
      toVersion: CURRENT_SCHEMA_VERSION,
      backupPath: snapshotPath,
      steps: applied,
      timestamp: now.toISOString(),
    };
    logger.info('Database schema migrated', { ...event });
    options.onMigrationEvent?.(event);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // ignore close failure during failed open/migration
    }
    throw error;
  }
}

function migrateProjectDescriptionVersions(db: Db): void {
  const versionsTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_description_versions'")
    .get() as { name: string } | undefined;
  if (!versionsTable) return;

  const latestRows = db
    .prepare(
      `SELECT project_id, content_json, content_md, created_at
       FROM project_description_versions
       ORDER BY project_id ASC, version DESC, created_at DESC, rowid DESC`,
    )
    .all() as Array<{
      project_id: string;
      content_json: string | null;
      content_md: string | null;
      created_at: string | null;
    }>;
  const seen = new Set<string>();
  const updateProject = db.prepare(
    `UPDATE projects
     SET description_json = ?, description_md = ?, description_updated_at = ?, updated_at = ?
     WHERE id = ?`,
  );
  db.transaction(() => {
    for (const row of latestRows) {
      if (seen.has(row.project_id)) continue;
      seen.add(row.project_id);
      const updatedAt = row.created_at || nowIso();
      const contentJson = row.content_json && row.content_json.trim() ? row.content_json : '{}';
      const contentMd = row.content_md ?? '';
      updateProject.run(contentJson, contentMd, updatedAt, updatedAt, row.project_id);
    }
    db.exec('DROP TABLE IF EXISTS project_description_versions');
  })();
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

function rowToProject(row: any): ProjectRecord {
  const descriptionContent = parseJson<Record<string, unknown>>(row.description_json, {});
  return {
    id: row.id,
    name: row.name,
    descriptionMd: row.description_md,
    descriptionContent,
    descriptionJson: descriptionContent,
    descriptionUpdatedAt: row.description_updated_at ?? null,
    config: parseJson<ProjectConfig>(row.config_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createProject(
  db: Db,
  input: {
    id?: string;
    name: string;
    descriptionMd?: string;
    descriptionContent?: Record<string, unknown>;
    descriptionJson?: Record<string, unknown>;
    descriptionUpdatedAt?: string | null;
    config?: ProjectConfig;
  },
): ProjectRecord {
  const id = input.id || makeId('prj');
  const now = nowIso();
  const descriptionContent = input.descriptionContent ?? input.descriptionJson ?? {};
  const descriptionMd = input.descriptionMd || '';
  const descriptionUpdatedAt =
    input.descriptionUpdatedAt ?? (descriptionMd || Object.keys(descriptionContent).length > 0 ? now : null);
  db.prepare(
    `INSERT INTO projects (id, name, description_json, description_md, description_updated_at, config_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.name,
    JSON.stringify(descriptionContent),
    descriptionMd,
    descriptionUpdatedAt,
    JSON.stringify(input.config || {}),
    now,
    now,
  );
  return getProject(db, id)!;
}

export function getProject(db: Db, id: string): ProjectRecord | null {
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  return row ? rowToProject(row) : null;
}

export function getFirstProject(db: Db): ProjectRecord | null {
  const row = db.prepare('SELECT * FROM projects ORDER BY created_at ASC LIMIT 1').get();
  return row ? rowToProject(row) : null;
}

export function listProjects(db: Db): ProjectRecord[] {
  return db
    .prepare('SELECT * FROM projects ORDER BY created_at ASC')
    .all()
    .map(rowToProject);
}

// ---------------------------------------------------------------------------
// Requests and events
// ---------------------------------------------------------------------------

const DELIVERY_STATUSES: DeliveryStatus[] = [
  'pending',
  'not_applicable',
  'local_merged',
  'remote_pushed',
  'failed',
];

function rowToRequest(row: any): RequestRecord {
  const rawDeliveryStatus = row.delivery_status;
  const deliveryStatus: DeliveryStatus = DELIVERY_STATUSES.includes(rawDeliveryStatus)
    ? rawDeliveryStatus
    : 'pending';
  const rawDeliveryMode = row.delivery_mode;
  const deliveryMode: DeliveryMode | null =
    rawDeliveryMode === 'local' || rawDeliveryMode === 'remote' ? rawDeliveryMode : null;
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind as RequestKind,
    mode: (row.mode as ScenarioMode | null) || null,
    status: row.status as RequestStatus,
    input: parseJson<Record<string, unknown>>(row.input_json, {}),
    result: parseJson<Record<string, unknown> | null>(row.result_json, null),
    review: parseJson<Record<string, unknown> | null>(row.review_json, null),
    error: row.error,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    branch: row.branch,
    workspacePath: row.workspace_path ?? null,
    commitSha: row.commit_sha ?? null,
    deliveryMode,
    deliveryStatus,
    deliveryTargetBranch: row.delivery_target_branch ?? null,
    deliveryRemote: row.delivery_remote ?? null,
    deliveredCommitSha: row.delivered_commit_sha ?? null,
    deliveredAt: row.delivered_at ?? null,
    deliveryError: row.delivery_error ?? null,
    idempotencyKey: row.idempotency_key ?? null,
    idempotencyTool: row.idempotency_tool ?? null,
    idempotencyHash: row.idempotency_hash ?? null,
    createdAt: row.created_at,
    startedAt: row.started_at,
    reviewStartedAt: row.review_started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
  };
}

export function createRequest(
  db: Db,
  input: {
    id?: string;
    projectId: string;
    kind: RequestKind;
    mode?: ScenarioMode | null;
    status?: RequestStatus;
    input: Record<string, unknown>;
    maxAttempts?: number;
    attempt?: number;
    result?: Record<string, unknown> | null;
    review?: Record<string, unknown> | null;
    error?: string | null;
    branch?: string | null;
    workspacePath?: string | null;
    commitSha?: string | null;
    deliveryMode?: DeliveryMode | null;
    deliveryStatus?: DeliveryStatus;
    deliveryTargetBranch?: string | null;
    deliveryRemote?: string | null;
    deliveredCommitSha?: string | null;
    deliveredAt?: string | null;
    deliveryError?: string | null;
    idempotencyKey?: string | null;
    idempotencyTool?: string | null;
    idempotencyHash?: string | null;
    createdAt?: string;
    startedAt?: string | null;
    reviewStartedAt?: string | null;
    finishedAt?: string | null;
  },
): RequestRecord {
  const id = input.id || makeId('req');
  const now = input.createdAt || nowIso();
  db.prepare(
    `INSERT INTO requests (
       id, project_id, kind, mode, status, input_json, result_json, review_json, error,
       attempt, max_attempts, branch, workspace_path, commit_sha,
       delivery_mode, delivery_status, delivery_target_branch, delivery_remote,
       delivered_commit_sha, delivered_at, delivery_error,
       idempotency_key, idempotency_tool, idempotency_hash,
       created_at, started_at, review_started_at, finished_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.projectId,
    input.kind,
    input.mode || null,
    input.status || 'queued',
    JSON.stringify(input.input || {}),
    input.result ? JSON.stringify(input.result) : null,
    input.review ? JSON.stringify(input.review) : null,
    input.error || null,
    input.attempt ?? 1,
    input.maxAttempts ?? 3,
    input.branch || null,
    input.workspacePath || null,
    input.commitSha || null,
    input.deliveryMode || null,
    input.deliveryStatus || 'pending',
    input.deliveryTargetBranch || null,
    input.deliveryRemote || null,
    input.deliveredCommitSha || null,
    input.deliveredAt || null,
    input.deliveryError || null,
    input.idempotencyKey || null,
    input.idempotencyTool || null,
    input.idempotencyHash || null,
    now,
    input.startedAt || null,
    input.reviewStartedAt || null,
    input.finishedAt || null,
    now,
  );
  return getRequest(db, id)!;
}

export function getRequest(db: Db, id: string): RequestRecord | null {
  const row = db.prepare('SELECT * FROM requests WHERE id = ?').get(id);
  return row ? rowToRequest(row) : null;
}

export function listRequests(
  db: Db,
  filters: { projectId?: string; status?: string; kind?: string; q?: string; limit?: number } = {},
): RequestRecord[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.projectId) {
    clauses.push('project_id = ?');
    params.push(filters.projectId);
  }
  if (filters.status) {
    clauses.push('status = ?');
    params.push(filters.status);
  }
  if (filters.kind) {
    clauses.push('kind = ?');
    params.push(filters.kind);
  }
  const q = filters.q?.trim().toLowerCase();
  if (q) {
    clauses.push(
      `(instr(lower(id), ?) > 0
        OR instr(lower(kind), ?) > 0
        OR instr(lower(COALESCE(CASE WHEN json_valid(result_json) THEN json_extract(result_json, '$.summary') END, '')), ?) > 0
        OR instr(lower(COALESCE(error, '')), ?) > 0)`,
    );
    params.push(q, q, q, q);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 500);
  return db
    .prepare(`SELECT * FROM requests ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(...params, limit)
    .map(rowToRequest);
}

export function listRequestsPage(
  db: Db,
  filters: { projectId?: string; status?: string; kind?: string; q?: string } = {},
  pagination: { limit: number; cursor?: string | null } = { limit: 50 },
): { items: RequestRecord[]; nextCursor: string | null; hasMore: boolean } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.projectId) {
    clauses.push('project_id = ?');
    params.push(filters.projectId);
  }
  if (filters.status) {
    clauses.push('status = ?');
    params.push(filters.status);
  }
  if (filters.kind) {
    clauses.push('kind = ?');
    params.push(filters.kind);
  }
  const q = filters.q?.trim().toLowerCase();
  if (q) {
    clauses.push(
      `(instr(lower(id), ?) > 0
        OR instr(lower(kind), ?) > 0
        OR instr(lower(COALESCE(CASE WHEN json_valid(result_json) THEN json_extract(result_json, '$.summary') END, '')), ?) > 0
        OR instr(lower(COALESCE(error, '')), ?) > 0)`,
    );
    params.push(q, q, q, q);
  }
  const cursor = pagination.cursor
    ? decodeCursor('requests', pagination.cursor, { keyType: 'number' })
    : null;
  if (cursor) {
    clauses.push('(created_at < ? OR (created_at = ? AND rowid < ?))');
    params.push(cursor.sort, cursor.sort, cursor.key);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = pagination.limit;
  const rows = db
    .prepare(
      `SELECT rowid AS _rowid, * FROM requests ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(...params, limit + 1) as any[];
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  return {
    items: pageRows.map(rowToRequest),
    nextCursor:
      hasMore && last ? encodeCursor('requests', last.created_at, Number(last._rowid)) : null,
    hasMore,
  };
}

export interface IdempotentCreateInput {
  key: string;
  tool: string;
  hash: string;
}

export function createRequestIdempotent(
  db: Db,
  input: Parameters<typeof createRequest>[1],
  idempotency: IdempotentCreateInput,
): { request: RequestRecord; replayed: boolean } {
  const resolveExisting = (existingRow: any): { request: RequestRecord; replayed: boolean } => {
    const existing = rowToRequest(existingRow);
    if ((existing.idempotencyHash || '') !== idempotency.hash) {
      throw new AppError(
        'IDEMPOTENCY_CONFLICT',
        `Idempotency key '${idempotency.key}' was already used for ${idempotency.tool} with different arguments`,
        {
          details: {
            request_id: existing.id,
            tool: idempotency.tool,
            kind: existing.kind,
            idempotency_key: idempotency.key,
          },
        },
      );
    }
    return { request: existing, replayed: true };
  };
  const findExisting = () =>
    db
      .prepare(
        `SELECT * FROM requests
         WHERE project_id = ? AND idempotency_tool = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(input.projectId, idempotency.tool, idempotency.key);
  const tx = db.transaction(() => {
    const existingRow = findExisting();
    if (existingRow) return resolveExisting(existingRow);
    const request = createRequest(db, {
      ...input,
      idempotencyKey: idempotency.key,
      idempotencyTool: idempotency.tool,
      idempotencyHash: idempotency.hash,
    });
    return { request, replayed: false };
  });
  try {
    return tx();
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      String((error as { code?: unknown }).code || '').startsWith('SQLITE_CONSTRAINT')
    ) {
      const existingRow = findExisting();
      if (existingRow) return resolveExisting(existingRow);
    }
    throw error;
  }
}

export function addEvent(
  db: Db,
  requestId: string,
  type: string,
  message?: string,
  data?: unknown,
): void {
  db.prepare(
    `INSERT INTO request_events (request_id, type, message, data_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(requestId, type, message || null, data ? JSON.stringify(data) : null, nowIso());
}

export function getEvents(db: Db, requestId: string) {
  return db
    .prepare('SELECT * FROM request_events WHERE request_id = ? ORDER BY id ASC')
    .all(requestId)
    .map((row: any) => ({
      id: row.id,
      requestId: row.request_id,
      type: row.type,
      message: row.message,
      data: parseJson<unknown>(row.data_json, null),
      createdAt: row.created_at,
    }));
}

export function getReviews(db: Db, requestId: string) {
  return db
    .prepare('SELECT * FROM reviews WHERE request_id = ? ORDER BY attempt ASC, created_at ASC')
    .all(requestId)
    .map((row: any) => ({
      id: row.id,
      requestId: row.request_id,
      attempt: row.attempt,
      verdict: row.verdict,
      summary: row.summary,
      findings: parseJson<ReviewFinding[]>(row.findings_json, []),
      raw: parseJson<unknown>(row.raw_json, null),
      createdAt: row.created_at,
    }));
}

export function addReview(
  db: Db,
  requestId: string,
  attempt: number,
  review: ReviewOutput,
): string {
  const id = makeId('rev');
  db.prepare(
    `INSERT INTO reviews (id, request_id, attempt, verdict, summary, findings_json, raw_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    requestId,
    attempt,
    review.verdict,
    review.summary,
    JSON.stringify(review.findings || []),
    JSON.stringify(review),
    nowIso(),
  );
  return id;
}

// ---------------------------------------------------------------------------
// Worker queue
// ---------------------------------------------------------------------------

export const TERMINAL_STATUSES: RequestStatus[] = ['approved', 'rejected', 'failed', 'cancelled'];

export function isTerminal(status: RequestStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

export function claimNextQueued(db: Db): RequestRecord | null {
  const claim = db.transaction(() => {
    const row = db
      .prepare(`SELECT * FROM requests WHERE status = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 1`)
      .get() as any;
    if (!row) return null;
    const now = nowIso();
    const updated = db
      .prepare(
        `UPDATE requests
         SET status = 'running', started_at = COALESCE(started_at, ?), error = NULL, updated_at = ?
         WHERE id = ? AND status = 'queued'`,
      )
      .run(now, now, row.id);
    if (updated.changes === 0) return null;
    addEvent(db, row.id, 'worker_started', `Attempt ${row.attempt} of ${row.max_attempts}`);
    return getRequest(db, row.id);
  });
  return claim();
}

export function setDraftResult(
  db: Db,
  requestId: string,
  output: WorkerOutput,
): void {
  const now = nowIso();
  db.prepare(
    `UPDATE requests
     SET result_json = ?, status = 'reviewing', review_started_at = ?, updated_at = ?
     WHERE id = ? AND status = 'running'`,
  ).run(JSON.stringify(output), now, now, requestId);
  addEvent(db, requestId, 'worker_completed', output.summary);
  addEvent(db, requestId, 'review_started', 'Architect is reviewing the job');
}

export function requeueForRetry(
  db: Db,
  request: RequestRecord,
  review: ReviewOutput,
  reviewId: string,
): void {
  const now = nowIso();
  const nextAttempt = request.attempt + 1;
  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE requests
       SET status = 'queued', attempt = ?, error = NULL, review_json = ?, updated_at = ?
       WHERE id = ? AND status = 'reviewing'`,
    ).run(nextAttempt, JSON.stringify(review), now, request.id);
    addEvent(
      db,
      request.id,
      'changes_requested',
      `Architect requested changes; retry ${nextAttempt} of ${request.maxAttempts}`,
      { reviewId, findings: review.findings },
    );
    addEvent(
      db,
      request.id,
      'retry_scheduled',
      `Attempt ${nextAttempt} of ${request.maxAttempts} queued`,
      { attempt: nextAttempt, reviewId },
    );
  });
  tx();
}

export function markReviewingRejected(
  db: Db,
  requestId: string,
  review: ReviewOutput,
): void {
  const now = nowIso();
  db.prepare(
    `UPDATE requests
     SET status = 'rejected', review_json = ?, finished_at = ?, updated_at = ?
     WHERE id = ? AND status = 'reviewing'`,
  ).run(JSON.stringify(review), now, now, requestId);
  if (review.verdict === 'changes_requested') {
    addEvent(
      db,
      requestId,
      'changes_requested',
      'Architect requested changes; retry attempts exhausted',
      { findings: review.findings },
    );
  }
  addEvent(db, requestId, 'rejected', review.summary);
}

export function markFailedOrRequeueOnError(
  db: Db,
  requestId: string,
  error: Error,
  options: { allowRetry?: boolean } = {},
): RequestRecord | null {
  const request = getRequest(db, requestId);
  if (!request || request.status === 'cancelled' || isTerminal(request.status)) return request;
  const now = nowIso();
  const message = error.message || String(error);
  const nonRetryable = (error as { retryable?: boolean }).retryable === false;
  const allowRetry = options.allowRetry !== false;
  if (allowRetry && !nonRetryable && request.attempt < request.maxAttempts) {
    db.prepare(
      `UPDATE requests
       SET status = 'queued', attempt = attempt + 1, error = ?, updated_at = ?
       WHERE id = ? AND status IN ('queued', 'running', 'reviewing')`,
    ).run(message, now, requestId);
    addEvent(db, requestId, 'worker_error', `Retrying after error: ${message}`);
  } else {
    db.prepare(
      `UPDATE requests
       SET status = 'failed', error = ?, finished_at = ?, updated_at = ?
       WHERE id = ? AND status IN ('queued', 'running', 'reviewing')`,
    ).run(message, now, now, requestId);
    addEvent(db, requestId, 'failed', message);
  }
  return getRequest(db, requestId);
}

export function cancelRequest(db: Db, requestId: string): RequestRecord | null {
  const request = getRequest(db, requestId);
  if (!request) return null;
  if (isTerminal(request.status)) return request;
  const now = nowIso();
  db.prepare(
    `UPDATE requests SET status = 'cancelled', finished_at = ?, updated_at = ?
     WHERE id = ? AND status NOT IN ('approved', 'rejected', 'failed', 'cancelled')`,
  ).run(now, now, requestId);
  addEvent(db, requestId, 'cancelled', 'Cancelled by caller');
  return getRequest(db, requestId);
}

export interface RecoverySummary {
  timestamp: string;
  recovered: number;
  failed: number;
  requeued: Array<{
    requestId: string;
    previousStatus: RequestStatus;
    previousAttempt: number;
    attempt: number;
    maxAttempts: number;
  }>;
  exhausted: Array<{
    requestId: string;
    previousStatus: RequestStatus;
    attempt: number;
    maxAttempts: number;
  }>;
}

export const RECOVERY_EXHAUSTED_MESSAGE =
  'Request interrupted by process restart; recovery attempts exhausted';

/**
 * Recover requests left in non-terminal in-flight states (running/reviewing) by a
 * previous process. Idempotent: only touches orphaned running/reviewing rows.
 */
export function recoverOrphanedRequests(db: Db): RecoverySummary {
  const tx = db.transaction((): RecoverySummary => {
    const rows = db
      .prepare(
        `SELECT * FROM requests
         WHERE status IN ('running', 'reviewing')
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as any[];
    const summary: RecoverySummary = {
      timestamp: nowIso(),
      recovered: 0,
      failed: 0,
      requeued: [],
      exhausted: [],
    };
    for (const row of rows) {
      const previousStatus = row.status as RequestStatus;
      const attempt = Number(row.attempt);
      const maxAttempts = Number(row.max_attempts);
      const now = nowIso();
      if (attempt < maxAttempts) {
        const nextAttempt = attempt + 1;
        const changed = db
          .prepare(
            `UPDATE requests
             SET status = 'queued', attempt = ?, error = NULL,
                 started_at = NULL, review_started_at = NULL, updated_at = ?
             WHERE id = ? AND status IN ('running', 'reviewing')`,
          )
          .run(nextAttempt, now, row.id);
        if (changed.changes > 0) {
          addEvent(
            db,
            row.id,
            'recovery_requeued',
            `Recovered orphaned ${previousStatus} request; attempt ${nextAttempt} of ${maxAttempts} queued`,
            { previousStatus, previousAttempt: attempt, attempt: nextAttempt, maxAttempts },
          );
          summary.recovered += 1;
          summary.requeued.push({
            requestId: row.id,
            previousStatus,
            previousAttempt: attempt,
            attempt: nextAttempt,
            maxAttempts,
          });
        }
      } else {
        const changed = db
          .prepare(
            `UPDATE requests
             SET status = 'failed', error = ?, finished_at = ?, updated_at = ?
             WHERE id = ? AND status IN ('running', 'reviewing')`,
          )
          .run(RECOVERY_EXHAUSTED_MESSAGE, now, now, row.id);
        if (changed.changes > 0) {
          addEvent(
            db,
            row.id,
            'recovery_failed',
            RECOVERY_EXHAUSTED_MESSAGE,
            { previousStatus, attempt, maxAttempts },
          );
          summary.failed += 1;
          summary.exhausted.push({
            requestId: row.id,
            previousStatus,
            attempt,
            maxAttempts,
          });
        }
      }
    }
    return summary;
  });
  return tx();
}

/**
 * Requeue an active request on graceful shutdown without consuming an attempt.
 * Preserves branch/workspace/result/review/commit/delivery/idempotency/artifacts.
 */
export function requeueForShutdown(db: Db, requestId: string): RequestRecord | null {
  const tx = db.transaction(() => {
    const current = getRequest(db, requestId);
    if (!current) return null;
    if (isTerminal(current.status) || current.status === 'cancelled') return current;
    const now = nowIso();
    const changed = db
      .prepare(
        `UPDATE requests
         SET status = 'queued', error = NULL, started_at = NULL, review_started_at = NULL, updated_at = ?
         WHERE id = ? AND status IN ('running', 'reviewing')`,
      )
      .run(now, requestId);
    if (changed.changes > 0) {
      addEvent(
        db,
        requestId,
        'requeued_for_shutdown',
        `Requeued after graceful shutdown (attempt ${current.attempt} preserved)`,
        {
          previousStatus: current.status,
          attempt: current.attempt,
          maxAttempts: current.maxAttempts,
          shutdown: true,
        },
      );
    }
    return getRequest(db, requestId);
  });
  return tx();
}

export function updateRequestRepository(
  db: Db,
  requestId: string,
  fields: { branch?: string | null; workspacePath?: string | null; commitSha?: string | null },
): void {
  const current = getRequest(db, requestId);
  if (!current) return;
  db.prepare(
    `UPDATE requests SET branch = ?, workspace_path = ?, commit_sha = ?, updated_at = ? WHERE id = ?`,
  ).run(
    fields.branch !== undefined ? fields.branch : current.branch,
    fields.workspacePath !== undefined ? fields.workspacePath : current.workspacePath,
    fields.commitSha !== undefined ? fields.commitSha : current.commitSha,
    nowIso(),
    requestId,
  );
}

// ---------------------------------------------------------------------------
// Scenarios and coverage
// ---------------------------------------------------------------------------

function rowToScenario(row: any): ScenarioRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    description: row.description,
    mode: row.mode as ScenarioMode,
    surface: (row.surface === 'ui' ? 'ui' : 'api'),
    contract: parseJson(row.contract_json, {}),
    sourceRefs: parseJson(row.source_refs_json, []),
    evidence: parseJson(row.evidence_json, []),
    openQuestions: parseJson(row.open_questions_json, []),
    sourceRequestId: row.source_request_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listScenarios(db: Db, projectId: string): ScenarioRecord[] {
  return db
    .prepare('SELECT * FROM scenarios WHERE project_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(projectId)
    .map(rowToScenario);
}

export function getScenario(db: Db, id: string): ScenarioRecord | null {
  const row = db.prepare('SELECT * FROM scenarios WHERE id = ?').get(id);
  return row ? rowToScenario(row) : null;
}

export function insertScenario(
  db: Db,
  projectId: string,
  draft: ScenarioDraft,
  sourceRequestId: string | null,
  id?: string,
): ScenarioRecord {
  const scenarioId = id || makeId('scn');
  const now = nowIso();
  db.prepare(
    `INSERT INTO scenarios (
       id, project_id, title, description, mode, surface, contract_json,
       source_refs_json, evidence_json, open_questions_json, source_request_id,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    scenarioId,
    projectId,
    draft.title,
    draft.description,
    draft.mode,
    draft.surface,
    JSON.stringify(draft.contract || {}),
    JSON.stringify(draft.sourceRefs || []),
    JSON.stringify(draft.evidence || []),
    JSON.stringify(draft.openQuestions || []),
    sourceRequestId,
    now,
    now,
  );
  return getScenario(db, scenarioId)!;
}

export function deleteScenarios(
  db: Db,
  projectId: string,
  scenarioIds: string[],
): { deletedIds: string[]; notFoundIds: string[] } {
  const uniqueIds = [...new Set(scenarioIds)];
  const tx = db.transaction(() => {
    const deletedIds: string[] = [];
    const notFoundIds: string[] = [];
    for (const scenarioId of uniqueIds) {
      const existing = getScenario(db, scenarioId);
      if (!existing || existing.projectId !== projectId) {
        notFoundIds.push(scenarioId);
        continue;
      }
      db.prepare('DELETE FROM scenarios WHERE id = ? AND project_id = ?').run(
        scenarioId,
        projectId,
      );
      deletedIds.push(scenarioId);
    }
    return { deletedIds, notFoundIds };
  });
  return tx();
}

export function updateScenario(
  db: Db,
  projectId: string,
  scenarioId: string,
  draft: ScenarioDraft,
  sourceRequestId: string | null,
): ScenarioRecord | null {
  const existing = getScenario(db, scenarioId);
  if (!existing || existing.projectId !== projectId) return null;
  const now = nowIso();
  db.prepare(
    `UPDATE scenarios
     SET title = ?, description = ?, mode = ?, surface = ?, contract_json = ?,
         source_refs_json = ?, evidence_json = ?, open_questions_json = ?,
         source_request_id = ?, updated_at = ?
     WHERE id = ? AND project_id = ?`,
  ).run(
    draft.title,
    draft.description,
    draft.mode,
    draft.surface,
    JSON.stringify(draft.contract || {}),
    JSON.stringify(draft.sourceRefs || []),
    JSON.stringify(draft.evidence || []),
    JSON.stringify(draft.openQuestions || []),
    sourceRequestId,
    now,
    scenarioId,
    projectId,
  );
  return getScenario(db, scenarioId);
}

export function addScenarioTest(
  db: Db,
  scenarioId: string,
  testFile: string,
  testName: string,
): void {
  db.prepare(
    `INSERT OR IGNORE INTO scenario_tests (scenario_id, test_file, test_name, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(scenarioId, testFile, testName, nowIso());
}

export interface ScenarioWithCoverage extends ScenarioRecord {
  coverage: CoverageStatus;
  links: Array<{
    testFile: string;
    testName: string;
    latestStatus: 'passed' | 'failed' | 'skipped' | null;
    lastRunAt: string | null;
  }>;
}

export type TestResultStatus = 'passed' | 'failed' | 'skipped';

function latestResultsByTest(db: Db, projectId: string) {
  const rows = db
    .prepare(
      `SELECT tr.test_file, tr.test_name, tr.status, r.finished_at
       FROM test_results tr
       JOIN test_runs r ON r.id = tr.test_run_id
       WHERE r.project_id = ?
       ORDER BY r.finished_at DESC, r.rowid DESC, tr.id DESC`,
    )
    .all(projectId) as any[];
  const map = new Map<string, { status: TestResultStatus; finishedAt: string }>();
  for (const row of rows) {
    const key = `${row.test_file}::${row.test_name}`;
    if (!map.has(key)) {
      const status: TestResultStatus =
        row.status === 'skipped' ? 'skipped' : row.status === 'failed' ? 'failed' : 'passed';
      map.set(key, { status, finishedAt: row.finished_at });
    }
  }
  return map;
}

function coverageFor(
  links: Array<{
    testFile: string;
    testName: string;
    latestStatus: TestResultStatus | null;
  }>,
): CoverageStatus {
  if (links.length === 0) return 'uncovered';
  if (links.some((l) => l.latestStatus === 'failed')) return 'failing';
  if (links.every((l) => l.latestStatus === 'passed')) return 'covered';
  return 'unknown';
}

export function deleteScenarioTestLinks(db: Db, scenarioId: string): void {
  db.prepare('DELETE FROM scenario_tests WHERE scenario_id = ?').run(scenarioId);
}

export function replaceScenarioTestLinks(
  db: Db,
  scenarioId: string,
  links: Array<{ testFile: string; testName: string }>,
): void {
  const unique = new Map<string, { testFile: string; testName: string }>();
  for (const link of links) {
    const key = `${link.testFile}\u0000${link.testName}`;
    if (!unique.has(key)) unique.set(key, link);
  }
  const tx = db.transaction(() => {
    deleteScenarioTestLinks(db, scenarioId);
    for (const link of unique.values()) {
      addScenarioTest(db, scenarioId, link.testFile, link.testName);
    }
  });
  tx();
}

export function listScenariosWithCoverage(db: Db, projectId: string): ScenarioWithCoverage[] {
  const scenarios = listScenarios(db, projectId);
  const links = db
    .prepare(
      `SELECT st.scenario_id, st.test_file, st.test_name
       FROM scenario_tests st
       JOIN scenarios s ON s.id = st.scenario_id
       WHERE s.project_id = ?
       ORDER BY st.id ASC`,
    )
    .all(projectId) as any[];
  const latest = latestResultsByTest(db, projectId);
  const linksByScenario = new Map<string, ScenarioWithCoverage['links']>();
  for (const row of links) {
    const latestResult = latest.get(`${row.test_file}::${row.test_name}`);
    const list = linksByScenario.get(row.scenario_id) || [];
    list.push({
      testFile: row.test_file,
      testName: row.test_name,
      latestStatus: latestResult?.status || null,
      lastRunAt: latestResult?.finishedAt || null,
    });
    linksByScenario.set(row.scenario_id, list);
  }
  return scenarios.map((scenario) => {
    const scenarioLinks = linksByScenario.get(scenario.id) || [];
    return {
      ...scenario,
      coverage: coverageFor(scenarioLinks),
      links: scenarioLinks,
    };
  });
}

export function listScenariosPage(
  db: Db,
  projectId: string,
  filters: { mode?: string; surface?: string; coverage?: string; q?: string } = {},
  pagination: { limit: number; cursor?: string | null } = { limit: 20 },
): { items: ScenarioWithCoverage[]; nextCursor: string | null; hasMore: boolean } {
  let scenarios = listScenariosWithCoverage(db, projectId);
  if (filters.mode) scenarios = scenarios.filter((scenario) => scenario.mode === filters.mode);
  if (filters.surface) scenarios = scenarios.filter((scenario) => scenario.surface === filters.surface);
  if (filters.coverage) {
    scenarios = scenarios.filter((scenario) => scenario.coverage === filters.coverage);
  }
  const q = filters.q?.trim().toLowerCase();
  if (q) {
    scenarios = scenarios.filter(
      (scenario) =>
        scenario.title.toLowerCase().includes(q) ||
        scenario.description.toLowerCase().includes(q) ||
        scenario.id.toLowerCase().includes(q),
    );
  }
  scenarios.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
  });
  const cursor = pagination.cursor
    ? decodeCursor('scenarios', pagination.cursor, { keyType: 'string' })
    : null;
  if (cursor) {
    const cursorKey = String(cursor.key);
    scenarios = scenarios.filter((scenario) => {
      if (scenario.createdAt < cursor.sort) return false;
      if (scenario.createdAt > cursor.sort) return true;
      return scenario.id > cursorKey;
    });
  }
  const limit = pagination.limit;
  const hasMore = scenarios.length > limit;
  const items = scenarios.slice(0, limit);
  const last = items[items.length - 1];
  return {
    items,
    nextCursor: hasMore && last ? encodeCursor('scenarios', last.createdAt, last.id) : null,
    hasMore,
  };
}

export function getScenarioWithCoverage(
  db: Db,
  projectId: string,
  scenarioId: string,
): ScenarioWithCoverage | null {
  return listScenariosWithCoverage(db, projectId).find((s) => s.id === scenarioId) || null;
}

function latestAttemptWorkerErrors(requestId: string, events: ReturnType<typeof getEvents>): string[] {
  let lastStart = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].type === 'worker_started') {
      lastStart = i;
      break;
    }
  }
  if (lastStart <= 0) return [];
  const prior = events.slice(0, lastStart);
  let previousStart = -1;
  for (let i = prior.length - 1; i >= 0; i -= 1) {
    if (prior[i].type === 'worker_started') {
      previousStart = i;
      break;
    }
  }
  const attemptEvents = prior.slice(previousStart + 1);
  const messages: string[] = [];
  for (const event of attemptEvents) {
    if (event.type === 'worker_error' && typeof event.message === 'string' && event.message.trim()) {
      messages.push(event.message);
    }
  }
  if (messages.length === 0) {
    for (const event of attemptEvents) {
      if (
        event.type === 'test_links_invalid' &&
        typeof event.message === 'string' &&
        event.message.trim()
      ) {
        messages.push(event.message);
      }
    }
  }
  const invalidEvents = attemptEvents
    .filter((event) => event.type === 'test_links_invalid')
    .map((event) => event.message)
    .filter((message): message is string => typeof message === 'string' && message.trim().length > 0);
  if (messages.length === 0 && invalidEvents.length > 0) {
    messages.push(invalidEvents[invalidEvents.length - 1]);
  }
  return messages.slice(-3);
}

export function buildWorkerContext(db: Db, request: RequestRecord): WorkerContext {
  const project = getProject(db, request.projectId)!;
  const scenarios = listScenarios(db, request.projectId);
  const links = listScenariosWithCoverage(db, request.projectId).flatMap((scenario) =>
    scenario.links.map((link) => ({
      scenarioId: scenario.id,
      testFile: link.testFile,
      testName: link.testName,
      latestStatus: link.latestStatus,
    })),
  );
  const reviews = getReviews(db, request.id).map((review) => ({
    attempt: review.attempt,
    verdict: review.verdict,
    summary: review.summary,
    findings: review.findings,
    createdAt: review.createdAt,
  }));
  const events = getEvents(db, request.id);
  const previousErrors = latestAttemptWorkerErrors(request.id, events);
  return {
    project,
    scenarios,
    testLinks: links,
    reviews,
    ...(previousErrors.length > 0 ? { previousErrors } : {}),
  };
}

function mapTestRunRows(db: Db, rows: any[]) {
  const resultsStmt = db.prepare(
    'SELECT * FROM test_results WHERE test_run_id = ? ORDER BY id ASC',
  );
  return rows.map((row: any) => ({
    id: row.id,
    projectId: row.project_id,
    requestId: row.request_id,
    command: row.command,
    status: row.status,
    exitCode: row.exit_code,
    output: row.output,
    stderr: row.stderr || '',
    durationMs: row.duration_ms ?? null,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    results: resultsStmt.all(row.id).map((r: any) => ({
      id: r.id,
      testRunId: r.test_run_id,
      scenarioId: r.scenario_id,
      testFile: r.test_file,
      testName: r.test_name,
      status: r.status,
    })),
  }));
}

export function getTestRuns(db: Db, projectId: string, limit = 50) {
  const rows = db
    .prepare(
      `SELECT * FROM test_runs WHERE project_id = ? ORDER BY finished_at DESC, rowid DESC LIMIT ?`,
    )
    .all(projectId, Math.min(Math.max(limit, 1), 200));
  return mapTestRunRows(db, rows);
}

export function getTestRunsPage(
  db: Db,
  projectId: string,
  filters: { status?: string; requestId?: string; q?: string } = {},
  pagination: { limit: number; cursor?: string | null } = { limit: 50 },
): { items: ReturnType<typeof getTestRuns>; nextCursor: string | null; hasMore: boolean } {
  const status = filters.status;
  const requestId = filters.requestId;
  const q = filters.q?.trim().toLowerCase();
  const cursor = pagination.cursor
    ? decodeCursor('test-runs', pagination.cursor, { keyType: 'number' })
    : null;
  const clauses = ['test_runs.project_id = ?'];
  const params: unknown[] = [projectId];
  if (status) {
    clauses.push('test_runs.status = ?');
    params.push(status);
  }
  if (requestId) {
    clauses.push('test_runs.request_id = ?');
    params.push(requestId);
  }
  if (q) {
    clauses.push(
      `(instr(lower(test_runs.command), ?) > 0
        OR instr(lower(COALESCE(test_runs.request_id, '')), ?) > 0
        OR EXISTS (
          SELECT 1 FROM test_results tr
          WHERE tr.test_run_id = test_runs.id
            AND (instr(lower(tr.test_name), ?) > 0 OR instr(lower(tr.test_file), ?) > 0)
        ))`,
    );
    params.push(q, q, q, q);
  }
  if (cursor) {
    clauses.push('(test_runs.finished_at < ? OR (test_runs.finished_at = ? AND test_runs.rowid < ?))');
    params.push(cursor.sort, cursor.sort, cursor.key);
  }
  const limit = pagination.limit;
  const rows = db
    .prepare(
      `SELECT test_runs.rowid AS _rowid, test_runs.* FROM test_runs
       WHERE ${clauses.join(' AND ')}
       ORDER BY test_runs.finished_at DESC, test_runs.rowid DESC LIMIT ?`,
    )
    .all(...params, limit + 1) as any[];
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  return {
    items: mapTestRunRows(db, pageRows),
    nextCursor:
      hasMore && last ? encodeCursor('test-runs', last.finished_at, Number(last._rowid)) : null,
    hasMore,
  };
}

function mapArtifactRows(rows: any[]) {
  return rows.map((row: any) => ({
    id: row.id,
    requestId: row.request_id,
    projectId: row.project_id,
    kind: row.kind,
    title: row.title,
    path: row.path,
    createdAt: row.created_at,
  }));
}

export function getArtifact(db: Db, id: string) {
  const row = db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id);
  return row ? mapArtifactRows([row])[0] : null;
}

export function getArtifacts(
  db: Db,
  filters: { projectId?: string; requestId?: string; kind?: string; q?: string } = {},
) {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.projectId) {
    clauses.push('project_id = ?');
    params.push(filters.projectId);
  }
  if (filters.requestId) {
    clauses.push('request_id = ?');
    params.push(filters.requestId);
  }
  if (filters.kind) {
    clauses.push('kind = ?');
    params.push(filters.kind);
  }
  const q = filters.q?.trim().toLowerCase();
  if (q) {
    clauses.push(
      `(instr(lower(title), ?) > 0
        OR instr(lower(path), ?) > 0
        OR instr(lower(id), ?) > 0
        OR instr(lower(COALESCE(request_id, '')), ?) > 0)`,
    );
    params.push(q, q, q, q);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT * FROM artifacts ${where} ORDER BY created_at DESC, rowid DESC LIMIT 200`)
    .all(...params);
  return mapArtifactRows(rows);
}

export function getArtifactsPage(
  db: Db,
  filters: { projectId?: string; requestId?: string; kind?: string; q?: string } = {},
  pagination: { limit: number; cursor?: string | null } = { limit: 50 },
): { items: ReturnType<typeof getArtifacts>; nextCursor: string | null; hasMore: boolean } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.projectId) {
    clauses.push('project_id = ?');
    params.push(filters.projectId);
  }
  if (filters.requestId) {
    clauses.push('request_id = ?');
    params.push(filters.requestId);
  }
  if (filters.kind) {
    clauses.push('kind = ?');
    params.push(filters.kind);
  }
  const q = filters.q?.trim().toLowerCase();
  if (q) {
    clauses.push(
      `(instr(lower(title), ?) > 0
        OR instr(lower(path), ?) > 0
        OR instr(lower(id), ?) > 0
        OR instr(lower(COALESCE(request_id, '')), ?) > 0)`,
    );
    params.push(q, q, q, q);
  }
  const cursor = pagination.cursor
    ? decodeCursor('artifacts', pagination.cursor, { keyType: 'number' })
    : null;
  if (cursor) {
    clauses.push('(created_at < ? OR (created_at = ? AND rowid < ?))');
    params.push(cursor.sort, cursor.sort, cursor.key);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = pagination.limit;
  const rows = db
    .prepare(
      `SELECT rowid AS _rowid, * FROM artifacts ${where}
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(...params, limit + 1) as any[];
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  return {
    items: mapArtifactRows(pageRows),
    nextCursor:
      hasMore && last ? encodeCursor('artifacts', last.created_at, Number(last._rowid)) : null,
    hasMore,
  };
}

// ---------------------------------------------------------------------------
// Apply approved worker output
// ---------------------------------------------------------------------------

function writeArtifactFile(artifactsDir: string, requestId: string, artifact: ArtifactInput): string {
  const safeName = artifact.path.replace(/^\/+/, '').replace(/\.\./g, '');
  const fullPath = path.join(path.resolve(artifactsDir), requestId, safeName);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, artifact.content ?? '', 'utf8');
  return fullPath;
}

export function persistArtifacts(
  db: Db,
  requestId: string,
  projectId: string | null,
  artifacts: ArtifactInput[],
  artifactsDir: string,
): void {
  const now = nowIso();
  const exists = db.prepare(
    'SELECT id FROM artifacts WHERE request_id = ? AND kind = ? AND path = ? LIMIT 1',
  );
  for (const artifact of artifacts || []) {
    let artifactPath = artifact.path;
    if (artifact.content !== undefined) {
      artifactPath = writeArtifactFile(artifactsDir, requestId, artifact);
    }
    if (exists.get(requestId, artifact.kind, artifactPath)) continue;
    db.prepare(
      `INSERT INTO artifacts (id, request_id, project_id, kind, title, path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      makeId('art'),
      requestId,
      projectId,
      artifact.kind,
      artifact.title,
      artifactPath,
      now,
    );
  }
}

export function applyWorkerOutput(
  db: Db,
  request: RequestRecord,
  output: WorkerOutput,
  artifactsDir: string,
): void {
  const tx = db.transaction(() => {
    const now = nowIso();
    const requestedTargetIds = Array.isArray(request.input.scenario_ids)
      ? (request.input.scenario_ids as unknown[]).filter((id): id is string => typeof id === 'string')
      : [];
    const targetSet = new Set(requestedTargetIds);

    // Scenarios created or updated in place by plan_scenario
    const scenarioIds: string[] = [];
    const createdScenarioIds: string[] = [];
    const updatedScenarioIds: string[] = [];
    for (const draft of output.scenarios || []) {
      if (draft.id) {
        if (!targetSet.has(draft.id)) {
          throw new Error(
            `Refusing to update scenario ${draft.id}: it is not in request scenario_ids`,
          );
        }
        const updated = updateScenario(db, request.projectId, draft.id, draft, request.id);
        if (!updated) {
          throw new Error(`Requested scenario not found for update: ${draft.id}`);
        }
        updatedScenarioIds.push(updated.id);
        scenarioIds.push(updated.id);
      } else {
        if (targetSet.size > 0) {
          throw new Error(
            'Refusing to create a new scenario when request scenario_ids targets existing scenarios',
          );
        }
        const scenario = insertScenario(db, request.projectId, draft, request.id);
        createdScenarioIds.push(scenario.id);
        scenarioIds.push(scenario.id);
      }
    }

    // Scenario -> test links: returned links are the complete desired set for
    // each mentioned scenario; unmentioned scenarios keep their existing links.
    const linksByScenario = new Map<string, Array<{ testFile: string; testName: string }>>();
    for (const link of output.tests || []) {
      const scenario = getScenario(db, link.scenarioId);
      if (!scenario || scenario.projectId !== request.projectId) {
        throw new Error(`Unknown scenario id for test link: ${link.scenarioId}`);
      }
      const list = linksByScenario.get(link.scenarioId) || [];
      const key = `${link.testFile}\u0000${link.testName}`;
      if (!list.some((existing) => `${existing.testFile}\u0000${existing.testName}` === key)) {
        list.push({ testFile: link.testFile, testName: link.testName });
      }
      linksByScenario.set(link.scenarioId, list);
    }
    for (const [scenarioId, links] of linksByScenario.entries()) {
      replaceScenarioTestLinks(db, scenarioId, links);
    }

    // Test run and results
    let testRunId: string | null = null;
    if (output.testRun) {
      testRunId = makeId('run');
      const run = output.testRun;
      db.prepare(
        `INSERT INTO test_runs (id, project_id, request_id, command, status, exit_code, output, stderr, duration_ms, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        testRunId,
        request.projectId,
        request.id,
        run.command,
        run.status,
        run.exitCode,
        run.output,
        run.stderr || '',
        run.durationMs ?? null,
        run.startedAt,
        run.finishedAt,
      );
      const matchingScenario = db.prepare(
        `SELECT st.scenario_id
         FROM scenario_tests st
         JOIN scenarios s ON s.id = st.scenario_id
         WHERE s.project_id = ? AND st.test_file = ? AND st.test_name = ?
         ORDER BY st.id ASC LIMIT 1`,
      );
      for (const result of run.results || []) {
        let resultScenarioId = result.scenarioId || null;
        if (!resultScenarioId) {
          const matched = matchingScenario.get(
            request.projectId,
            result.testFile,
            result.testName,
          ) as { scenario_id?: string } | undefined;
          resultScenarioId = matched?.scenario_id || null;
        }
        db.prepare(
          `INSERT INTO test_results (test_run_id, scenario_id, test_file, test_name, status)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(
          testRunId,
          resultScenarioId,
          result.testFile,
          result.testName,
          result.status,
        );
      }
    }

    // Latest-only project description: replace the single current description, never keep versions.
    let descriptionUpdated = false;
    if (output.description) {
      db.prepare(
        `UPDATE projects
         SET description_json = ?, description_md = ?, description_updated_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        JSON.stringify(output.description.content),
        output.description.markdown,
        now,
        now,
        request.projectId,
      );
      descriptionUpdated = true;
    }

    // Artifacts
    persistArtifacts(db, request.id, request.projectId, output.artifacts || [], artifactsDir);

    const applied = {
      ...output,
      applied: {
        scenarioIds,
        createdScenarioIds,
        updatedScenarioIds,
        testRunId,
        descriptionUpdated,
        appliedAt: now,
      },
    };
    db.prepare(
      `UPDATE requests
       SET result_json = ?, updated_at = ?
       WHERE id = ? AND status = 'reviewing'`,
    ).run(JSON.stringify(applied), now, request.id);
  });
  tx();
}

export interface DeliveryOutcomeInput {
  status: DeliveryStatus;
  mode: DeliveryMode;
  targetBranch: string | null;
  remote: string | null;
  deliveredCommitSha: string | null;
  deliveredAt: string | null;
  error: string | null;
}

function deliveryEventData(delivery: DeliveryOutcomeInput) {
  return {
    deliveryMode: delivery.mode,
    deliveryStatus: delivery.status,
    deliveryTargetBranch: delivery.targetBranch,
    deliveryRemote: delivery.remote,
    deliveredCommitSha: delivery.deliveredCommitSha,
    deliveredAt: delivery.deliveredAt,
    ...(delivery.error ? { deliveryError: delivery.error } : {}),
  };
}

export function completeApprovedRequest(
  db: Db,
  requestId: string,
  summary: string,
  delivery: DeliveryOutcomeInput,
): boolean {
  const tx = db.transaction(() => {
    const current = getRequest(db, requestId);
    if (!current || current.status !== 'reviewing') return false;
    const now = delivery.deliveredAt || nowIso();
    const result = db
      .prepare(
        `UPDATE requests
         SET status = 'approved', error = NULL,
             delivery_status = ?, delivery_mode = ?, delivery_target_branch = ?,
             delivery_remote = ?, delivered_commit_sha = ?, delivered_at = ?,
             delivery_error = NULL, finished_at = ?, updated_at = ?
         WHERE id = ? AND status = 'reviewing'`,
      )
      .run(
        delivery.status,
        delivery.mode,
        delivery.targetBranch,
        delivery.remote,
        delivery.deliveredCommitSha,
        now,
        now,
        now,
        requestId,
      );
    if (result.changes === 0) return false;
    if (delivery.status === 'not_applicable') {
      addEvent(
        db,
        requestId,
        'delivery_not_applicable',
        'No test repository changes to merge or push',
        deliveryEventData(delivery),
      );
    } else {
      addEvent(
        db,
        requestId,
        'delivery_completed',
        `Delivery completed: ${delivery.status}`,
        deliveryEventData(delivery),
      );
    }
    const currentResult =
      current.result && typeof current.result === 'object'
        ? (current.result as Record<string, unknown>)
        : {};
    const applied =
      currentResult.applied && typeof currentResult.applied === 'object'
        ? (currentResult.applied as Record<string, unknown>)
        : {};
    addEvent(db, requestId, 'approved', summary, {
      ...applied,
      ...deliveryEventData(delivery),
    });
    return true;
  });
  return tx();
}

export function failApprovedDelivery(
  db: Db,
  requestId: string,
  delivery: DeliveryOutcomeInput,
): boolean {
  const tx = db.transaction(() => {
    const current = getRequest(db, requestId);
    if (!current || current.status !== 'reviewing') return false;
    const now = delivery.deliveredAt || nowIso();
    const error = delivery.error || 'Delivery failed';
    const result = db
      .prepare(
        `UPDATE requests
         SET status = 'failed', error = ?,
             delivery_status = 'failed', delivery_mode = ?, delivery_target_branch = ?,
             delivery_remote = ?, delivered_commit_sha = ?, delivered_at = ?,
             delivery_error = ?, finished_at = ?, updated_at = ?
         WHERE id = ? AND status = 'reviewing'`,
      )
      .run(
        error,
        delivery.mode,
        delivery.targetBranch,
        delivery.remote,
        delivery.deliveredCommitSha,
        now,
        error,
        now,
        now,
        requestId,
      );
    if (result.changes === 0) return false;
    addEvent(db, requestId, 'delivery_failed', error, {
      deliveryMode: delivery.mode,
      deliveryStatus: 'failed',
      deliveryTargetBranch: delivery.targetBranch,
      deliveryRemote: delivery.remote,
      commitSha: delivery.deliveredCommitSha,
      error,
    });
    return true;
  });
  return tx();
}
