import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import Database from 'better-sqlite3';
import { CURRENT_SCHEMA_VERSION } from './db.js';

export const BACKUP_FORMAT = 'ainella-backup';
export const BACKUP_FORMAT_VERSION = 1;
export const DEFAULT_BACKUP_RETENTION = 7;
export const BACKUP_PREFIX = 'ainella-backup';
export const PRE_RESTORE_PREFIX = 'ainella-pre-restore';

export interface BackupPathConfig {
  dataDir: string;
  dbPath: string;
  artifactsDir: string;
  testRepoPath: string;
  backupDir: string;
}

export interface BackupManifestEntry {
  path: string;
  size: number;
  sha256: string;
  mode: number;
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  formatVersion: typeof BACKUP_FORMAT_VERSION;
  createdAt: string;
  schemaVersion: number;
  included: string[];
  excluded: string[];
  database: BackupManifestEntry;
  files: BackupManifestEntry[];
  totals: {
    files: number;
    bytes: number;
  };
}

export interface BackupOptions extends Partial<BackupPathConfig> {
  retention?: number;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  label?: string;
  /** Set false for safety snapshots so existing backups are never pruned. */
  prune?: boolean;
  onWarning?: (message: string) => void;
}

export interface BackupResult {
  backupPath: string;
  manifestPath: string;
  checksumPath: string;
  createdAt: string;
  schemaVersion: number;
  fileCount: number;
  totalBytes: number;
  pruned: string[];
  warnings: string[];
}

export interface RestoreOptions extends Partial<BackupPathConfig> {
  backupPath: string;
  force?: boolean;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  onWarning?: (message: string) => void;
}

export interface RestoreResult {
  backupPath: string;
  restoredAt: string;
  dryRun: boolean;
  schemaVersion: number;
  filesRestored: number;
  totalBytes: number;
  dbPath: string;
  artifactsDir: string;
  testRepoPath: string;
  safetyBackupPath: string | null;
  warnings: string[];
}

function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

function positiveInt(value: unknown, fallback: number, label: string): number {
  if (value === undefined || value === null || value === '') return fallback;
  const text = typeof value === 'number' ? String(value) : String(value).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid ${label} '${String(value)}': expected a positive integer`);
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ${label} '${String(value)}': expected a positive integer`);
  }
  return parsed;
}

export function resolveBackupPaths(
  options: Partial<BackupPathConfig> = {},
  env: NodeJS.ProcessEnv = process.env,
): BackupPathConfig {
  const dataDirOption = options.dataDir?.trim() || envValue(env, 'DATA_DIR');
  const dbPathOption = options.dbPath?.trim() || envValue(env, 'DB_PATH');
  const fallbackDataDir = dataDirOption || path.resolve('data');
  const dbPath = path.resolve(dbPathOption || path.join(fallbackDataDir, 'manager.sqlite'));
  const dataDir = path.resolve(dataDirOption || path.dirname(dbPath));
  const artifactsDir = path.resolve(
    options.artifactsDir?.trim() || envValue(env, 'ARTIFACTS_DIR') || path.join(dataDir, 'artifacts'),
  );
  const testRepoPath = path.resolve(
    options.testRepoPath?.trim() || envValue(env, 'TEST_REPO_PATH') || path.join(dataDir, 'test-repo'),
  );
  const backupDir = path.resolve(
    options.backupDir?.trim() || envValue(env, 'BACKUP_DIR') || path.join(path.dirname(dbPath), 'backups'),
  );
  return { dataDir, dbPath, artifactsDir, testRepoPath, backupDir };
}

export function resolveBackupRetention(
  options: { retention?: number; env?: NodeJS.ProcessEnv } = {},
): number {
  if (options.retention !== undefined) {
    return positiveInt(options.retention, DEFAULT_BACKUP_RETENTION, 'BACKUP_RETENTION');
  }
  return positiveInt(
    envValue(options.env ?? process.env, 'BACKUP_RETENTION'),
    DEFAULT_BACKUP_RETENTION,
    'BACKUP_RETENTION',
  );
}

function timestampForName(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.(\d{3})Z$/, '$1Z');
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function toPosixPath(relativePath: string): string {
  return relativePath.split(path.sep).join('/');
}

function safeRelativePath(relativePath: string): string {
  if (!relativePath || path.isAbsolute(relativePath)) return '';
  const normalized = path.posix.normalize(relativePath.replace(/\\/g, '/'));
  if (normalized.startsWith('../') || normalized === '..' || normalized.startsWith('/')) return '';
  return normalized;
}

interface CollectedFile {
  sourcePath: string;
  manifestPath: string;
  mode: number;
  size: number;
}

function collectRegularFiles(
  sourceRoot: string,
  prefix: string,
  options: { excludedTopLevel?: Set<string>; warning?: (message: string) => void } = {},
): CollectedFile[] {
  const files: CollectedFile[] = [];
  if (!fs.existsSync(sourceRoot)) return files;
  const rootStat = fs.lstatSync(sourceRoot);
  if (!rootStat.isDirectory()) {
    throw new Error(`Backup source path is not a directory: ${sourceRoot}`);
  }
  const walk = (dir: string, relativeDir: string, depth: number) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const relative = relativeDir ? path.join(relativeDir, entry.name) : entry.name;
      if (depth === 0 && options.excludedTopLevel?.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        options.warning?.(`Skipped symlink during backup: ${toPosixPath(path.join(prefix, relative))}`);
        continue;
      }
      if (entry.isDirectory()) {
        walk(full, relative, depth + 1);
        continue;
      }
      if (!entry.isFile()) {
        options.warning?.(`Skipped special file during backup: ${toPosixPath(path.join(prefix, relative))}`);
        continue;
      }
      const stat = fs.lstatSync(full);
      files.push({
        sourcePath: full,
        manifestPath: toPosixPath(path.posix.join(prefix, relative.split(path.sep).join('/'))),
        mode: stat.mode & 0o777,
        size: stat.size,
      });
    }
  };
  walk(sourceRoot, '', 0);
  return files;
}

function newBackupDir(backupDir: string, prefix: string, now: Date): string {
  const timestamp = timestampForName(now);
  let candidate = path.join(backupDir, `${prefix}-${timestamp}`);
  let suffix = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(backupDir, `${prefix}-${timestamp}-${suffix}`);
    suffix += 1;
  }
  return candidate;
}

/** Create a consistent online backup directory with manifest, hashes and bounded retention. */
export async function createBackup(options: BackupOptions = {}): Promise<BackupResult> {
  const env = options.env ?? process.env;
  const paths = resolveBackupPaths(options, env);
  const retention = resolveBackupRetention({ retention: options.retention, env });
  const now = options.now ?? new Date();
  const prefix = options.label ?? BACKUP_PREFIX;
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(message);
    options.onWarning?.(message);
  };

  if (!fs.existsSync(paths.dbPath)) {
    throw new Error(`Database not found for backup: ${paths.dbPath}`);
  }
  fs.mkdirSync(paths.backupDir, { recursive: true, mode: 0o700 });
  const finalPath = newBackupDir(paths.backupDir, prefix, now);
  const stagingPath = path.join(
    paths.backupDir,
    `.tmp-${prefix}-${randomBytes(4).toString('hex')}`,
  );
  fs.mkdirSync(stagingPath, { recursive: true, mode: 0o700 });
  let committed = false;
  try {
    const databaseDir = path.join(stagingPath, 'database');
    fs.mkdirSync(databaseDir, { recursive: true, mode: 0o700 });
    const snapshotPath = path.join(databaseDir, 'manager.sqlite');

    // Consistent online SQLite snapshot via VACUUM INTO from a read-only connection.
    const sourceDb = new Database(paths.dbPath, { readonly: true, fileMustExist: true });
    let schemaVersion = 0;
    try {
      sourceDb.pragma('busy_timeout = 10000');
      const integrity = sourceDb.pragma('integrity_check', { simple: true });
      if (integrity !== 'ok') {
        throw new Error(`Source database integrity_check failed: ${String(integrity)}`);
      }
      schemaVersion = Number(sourceDb.pragma('user_version', { simple: true })) || 0;
      sourceDb.prepare('VACUUM INTO ?').run(snapshotPath);
    } finally {
      sourceDb.close();
    }
    fs.chmodSync(snapshotPath, 0o600);

    const verifySnapshot = new Database(snapshotPath, { readonly: true, fileMustExist: true });
    try {
      const integrity = verifySnapshot.pragma('integrity_check', { simple: true });
      if (integrity !== 'ok') {
        throw new Error(`Backup database snapshot integrity_check failed: ${String(integrity)}`);
      }
    } finally {
      verifySnapshot.close();
    }

    const databaseStat = fs.lstatSync(snapshotPath);
    const databaseEntry: BackupManifestEntry = {
      path: 'database/manager.sqlite',
      size: databaseStat.size,
      sha256: await sha256File(snapshotPath),
      mode: databaseStat.mode & 0o777,
    };

    const collected: CollectedFile[] = [
      ...collectRegularFiles(paths.artifactsDir, 'artifacts', { warning: warn }),
      ...collectRegularFiles(paths.testRepoPath, 'test-repo', {
        excludedTopLevel: new Set(['node_modules']),
        warning: warn,
      }),
    ];

    const manifestFiles: BackupManifestEntry[] = [];
    for (const file of collected) {
      const destination = path.join(stagingPath, ...file.manifestPath.split('/'));
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(file.sourcePath, destination);
      fs.chmodSync(destination, file.mode);
      const stat = fs.lstatSync(destination);
      manifestFiles.push({
        path: file.manifestPath,
        size: stat.size,
        sha256: await sha256File(destination),
        mode: stat.mode & 0o777,
      });
    }

    const totalBytes =
      databaseEntry.size + manifestFiles.reduce((sum, entry) => sum + entry.size, 0);
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      createdAt: now.toISOString(),
      schemaVersion,
      included: ['database', 'artifacts', 'test-repo'],
      excluded: [
        'workspaces',
        'review-workspaces',
        'pi-sessions',
        'test-repo/node_modules',
        'symlinks',
      ],
      database: databaseEntry,
      files: manifestFiles,
      totals: {
        files: manifestFiles.length + 1,
        bytes: totalBytes,
      },
    };
    const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestPath = path.join(stagingPath, 'manifest.json');
    const checksumPath = path.join(stagingPath, 'manifest.sha256');
    fs.writeFileSync(manifestPath, manifestJson, { mode: 0o600 });
    const manifestHash = createHash('sha256').update(manifestJson).digest('hex');
    fs.writeFileSync(checksumPath, `${manifestHash}  manifest.json\n`, { mode: 0o600 });

    fs.renameSync(stagingPath, finalPath);
    committed = true;

    const pruned: string[] = [];
    if (options.prune !== false) {
      const existing = fs
        .readdirSync(paths.backupDir, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() &&
            entry.name.startsWith(`${prefix}-`) &&
            entry.name !== path.basename(finalPath),
        )
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
      const excess = existing.length + 1 - retention;
      for (let i = 0; i < excess; i += 1) {
        fs.rmSync(path.join(paths.backupDir, existing[i]), { recursive: true, force: true });
        pruned.push(existing[i]);
      }
    }

    return {
      backupPath: finalPath,
      manifestPath: path.join(finalPath, 'manifest.json'),
      checksumPath: path.join(finalPath, 'manifest.sha256'),
      createdAt: manifest.createdAt,
      schemaVersion,
      fileCount: manifest.totals.files,
      totalBytes: manifest.totals.bytes,
      pruned,
      warnings,
    };
  } finally {
    if (!committed) {
      try {
        fs.rmSync(stagingPath, { recursive: true, force: true });
      } catch {
        // ignore staging cleanup error
      }
    }
  }
}

export function verifyBackupManifestChecksum(backupPath: string): BackupManifest {
  const manifestPath = path.join(backupPath, 'manifest.json');
  const checksumPath = path.join(backupPath, 'manifest.sha256');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Backup manifest missing: ${manifestPath}`);
  }
  if (!fs.existsSync(checksumPath)) {
    throw new Error(`Backup manifest checksum missing: ${checksumPath}`);
  }
  const manifestRaw = fs.readFileSync(manifestPath);
  const expectedLine = fs.readFileSync(checksumPath, 'utf8').trim().split(/\s+/)[0] || '';
  const actual = createHash('sha256').update(manifestRaw).digest('hex');
  if (!expectedLine || expectedLine !== actual) {
    throw new Error(`Backup manifest checksum mismatch for ${manifestPath}`);
  }
  let parsed: BackupManifest;
  try {
    parsed = JSON.parse(manifestRaw.toString('utf8')) as BackupManifest;
  } catch {
    throw new Error(`Backup manifest is not valid JSON: ${manifestPath}`);
  }
  if (parsed.format !== BACKUP_FORMAT || parsed.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new Error(
      `Unsupported backup manifest format '${String(parsed.format)}' v${String(parsed.formatVersion)}`,
    );
  }
  if (!Number.isSafeInteger(parsed.schemaVersion) || parsed.schemaVersion < 0) {
    throw new Error(`Backup manifest has invalid schemaVersion: ${String(parsed.schemaVersion)}`);
  }
  if (parsed.schemaVersion > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `Backup schema version ${parsed.schemaVersion} is newer than supported version ${CURRENT_SCHEMA_VERSION}; refusing to restore`,
    );
  }
  return parsed;
}

export async function verifyBackup(backupPath: string): Promise<BackupManifest> {
  if (!fs.existsSync(backupPath) || !fs.statSync(backupPath).isDirectory()) {
    throw new Error(`Backup directory not found: ${backupPath}`);
  }
  const manifest = verifyBackupManifestChecksum(backupPath);
  const allEntries = [manifest.database, ...manifest.files];
  if (!Array.isArray(allEntries) || allEntries.length === 0) {
    throw new Error('Backup manifest contains no files');
  }
  if (!manifest.database || manifest.database.path !== 'database/manager.sqlite') {
    throw new Error('Backup manifest is missing the database snapshot entry');
  }
  for (const entry of allEntries) {
    const safe = safeRelativePath(entry.path);
    if (!safe || safe !== entry.path) {
      throw new Error(`Backup manifest contains unsafe path: ${String(entry.path)}`);
    }
    const full = path.join(backupPath, ...safe.split('/'));
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      throw new Error(`Backup file missing: ${entry.path}`);
    }
    const stat = fs.lstatSync(full);
    if (stat.size !== entry.size) {
      throw new Error(`Backup file size mismatch for ${entry.path}`);
    }
    const hash = await sha256File(full);
    if (hash !== entry.sha256) {
      throw new Error(`Backup file hash mismatch for ${entry.path}`);
    }
  }

  const dbPath = path.join(backupPath, ...manifest.database.path.split('/'));
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const integrity = db.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') {
      throw new Error(`Backup database integrity_check failed: ${String(integrity)}`);
    }
    const version = Number(db.pragma('user_version', { simple: true })) || 0;
    if (version !== manifest.schemaVersion) {
      throw new Error(
        `Backup database schema version ${version} does not match manifest schemaVersion ${manifest.schemaVersion}`,
      );
    }
  } finally {
    db.close();
  }
  return manifest;
}

function assertTargetDatabaseNotActive(dbPath: string, force: boolean): void {
  if (force || !fs.existsSync(dbPath)) return;
  let probe: Database.Database | null = null;
  try {
    probe = new Database(dbPath);
    probe.pragma('busy_timeout = 0');
    probe.exec('BEGIN IMMEDIATE');
    probe.exec('ROLLBACK');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked|locked/i.test(message)) {
      throw new Error(
        'Target database is locked/in use (stop the manager before restoring) or pass --force to override the lock check',
      );
    }
    // A damaged target database should still be replaceable from a verified backup.
  } finally {
    try {
      probe?.close();
    } catch {
      // ignore probe close failures
    }
  }
}

function hasExistingTargetData(paths: BackupPathConfig): boolean {
  if (fs.existsSync(paths.dbPath)) return true;
  for (const dir of [paths.artifactsDir, paths.testRepoPath]) {
    if (fs.existsSync(dir)) {
      try {
        if (fs.readdirSync(dir).length > 0) return true;
      } catch {
        // ignore unreadable target dir; restore handles it
      }
    }
  }
  return false;
}

function createEmptyDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o755 });
}

function copyBackupTree(
  backupRoot: string,
  prefix: 'artifacts' | 'test-repo',
  destination: string,
  manifest: BackupManifest,
): number {
  const entries = manifest.files.filter((entry) => entry.path.startsWith(`${prefix}/`));
  createEmptyDir(destination);
  let count = 0;
  for (const entry of entries) {
    const relative = entry.path.slice(prefix.length + 1);
    const safe = safeRelativePath(relative);
    if (!safe || safe !== relative) {
      throw new Error(`Backup manifest contains unsafe path: ${entry.path}`);
    }
    const source = path.join(backupRoot, ...entry.path.split('/'));
    const target = path.join(destination, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
    fs.copyFileSync(source, target);
    fs.chmodSync(target, entry.mode);
    count += 1;
  }
  return count;
}

function replaceDirectoryContents(targetDir: string, populate: (stagingDir: string) => void): void {
  const parent = path.dirname(targetDir);
  fs.mkdirSync(parent, { recursive: true });
  const suffix = randomBytes(6).toString('hex');
  const stagingDir = path.join(parent, `.${path.basename(targetDir)}.restore-${suffix}`);
  const oldDir = path.join(parent, `.${path.basename(targetDir)}.old-${suffix}`);
  try {
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o755 });
    populate(stagingDir);
    let movedOld = false;
    if (fs.existsSync(targetDir)) {
      fs.renameSync(targetDir, oldDir);
      movedOld = true;
    }
    try {
      fs.renameSync(stagingDir, targetDir);
    } catch (error) {
      if (movedOld && fs.existsSync(oldDir) && !fs.existsSync(targetDir)) {
        fs.renameSync(oldDir, targetDir);
      }
      throw error;
    }
    if (movedOld) fs.rmSync(oldDir, { recursive: true, force: true });
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.rmSync(oldDir, { recursive: true, force: true });
  }
}

/** Verify and restore a backup directory; refuses locked/in-use targets unless forced. */
export async function restoreBackup(options: RestoreOptions): Promise<RestoreResult> {
  const env = options.env ?? process.env;
  const paths = resolveBackupPaths(options, env);
  const backupPath = path.resolve(options.backupPath);
  const force = Boolean(options.force);
  const dryRun = Boolean(options.dryRun);
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(message);
    options.onWarning?.(message);
  };

  const manifest = await verifyBackup(backupPath);
  assertTargetDatabaseNotActive(paths.dbPath, force);

  if (dryRun) {
    return {
      backupPath,
      restoredAt: (options.now ?? new Date()).toISOString(),
      dryRun: true,
      schemaVersion: manifest.schemaVersion,
      filesRestored: manifest.totals.files,
      totalBytes: manifest.totals.bytes,
      dbPath: paths.dbPath,
      artifactsDir: paths.artifactsDir,
      testRepoPath: paths.testRepoPath,
      safetyBackupPath: null,
      warnings,
    };
  }

  let safetyBackupPath: string | null = null;
  if (hasExistingTargetData(paths)) {
    try {
      const safety = await createBackup({
        ...paths,
        backupDir: paths.backupDir,
        env,
        now: options.now ?? new Date(),
        label: PRE_RESTORE_PREFIX,
        prune: false,
        onWarning: warn,
      });
      safetyBackupPath = safety.backupPath;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!force) {
        throw new Error(
          `Failed to create pre-restore safety snapshot (${message}); stop the manager/check BACKUP_DIR or pass --force to restore without a safety snapshot`,
        );
      }
      warn(`Proceeding without pre-restore safety snapshot because --force was set: ${message}`);
    }
  }

  const restoredAtDate = options.now ?? new Date();
  const dbBackupPath = path.join(backupPath, ...manifest.database.path.split('/'));
  const dbTarget = paths.dbPath;
  fs.mkdirSync(path.dirname(dbTarget), { recursive: true });
  const tempDb = path.join(
    path.dirname(dbTarget),
    `.${path.basename(dbTarget)}.restore-${randomBytes(4).toString('hex')}`,
  );
  try {
    fs.copyFileSync(dbBackupPath, tempDb);
    fs.chmodSync(tempDb, manifest.database.mode);
    for (const sidecar of ['-wal', '-shm', '-journal']) {
      fs.rmSync(`${dbTarget}${sidecar}`, { force: true });
    }
    fs.renameSync(tempDb, dbTarget);
  } finally {
    fs.rmSync(tempDb, { force: true });
  }

  let filesRestored = 1;
  replaceDirectoryContents(paths.artifactsDir, (staging) => {
    filesRestored += copyBackupTree(backupPath, 'artifacts', staging, manifest);
  });
  replaceDirectoryContents(paths.testRepoPath, (staging) => {
    filesRestored += copyBackupTree(backupPath, 'test-repo', staging, manifest);
  });

  // Post-restore verification: database integrity + schema version match.
  const restoredDb = new Database(dbTarget, { readonly: true, fileMustExist: true });
  try {
    const integrity = restoredDb.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') {
      throw new Error(`Restored database integrity_check failed: ${String(integrity)}`);
    }
    const version = Number(restoredDb.pragma('user_version', { simple: true })) || 0;
    if (version !== manifest.schemaVersion) {
      throw new Error(
        `Restored database schema version ${version} does not match manifest schemaVersion ${manifest.schemaVersion}`,
      );
    }
  } finally {
    restoredDb.close();
  }

  return {
    backupPath,
    restoredAt: restoredAtDate.toISOString(),
    dryRun: false,
    schemaVersion: manifest.schemaVersion,
    filesRestored,
    totalBytes: manifest.totals.bytes,
    dbPath: paths.dbPath,
    artifactsDir: paths.artifactsDir,
    testRepoPath: paths.testRepoPath,
    safetyBackupPath,
    warnings,
  };
}
