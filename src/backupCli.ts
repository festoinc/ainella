import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createBackup,
  resolveBackupPaths,
  restoreBackup,
  type BackupResult,
  type RestoreResult,
} from './backup.js';

interface ParsedArgs {
  command: string;
  flags: Map<string, string | true>;
  positional: string[];
}

const VALUE_FLAGS = new Set([
  'data-dir',
  'db-path',
  'artifacts-dir',
  'test-repo-path',
  'backup-dir',
  'retention',
  'target',
  'backup',
  'source',
]);

export function parseBackupCliArgs(argv: string[]): ParsedArgs {
  const [command = '', ...rest] = argv;
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--help' || arg === '-h') {
      flags.set('help', true);
      continue;
    }
    if (arg === '--dry-run' || arg === '--force' || arg === '--json') {
      flags.set(arg.slice(2), true);
      continue;
    }
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (!VALUE_FLAGS.has(key)) {
        throw new Error(`Unknown option: --${key}`);
      }
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`Option --${key} requires a value`);
      }
      flags.set(key, value);
      i += 1;
      continue;
    }
    positional.push(arg);
  }
  return { command, flags, positional };
}

function flagString(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

function usage(): string {
  return `Ainella backup/restore CLI

Usage:
  backupCli.js backup [options]
  backupCli.js restore <backupDir> [options]
  backupCli.js restore --target <backupDir> [options]

Options:
  --data-dir <dir>         Data root (default DATA_DIR or dirname(DB_PATH) or ./data)
  --db-path <file>         SQLite DB path (default DB_PATH or <data-dir>/manager.sqlite)
  --artifacts-dir <dir>    Artifacts directory (default ARTIFACTS_DIR or <data-dir>/artifacts)
  --test-repo-path <dir>   Test repo directory (default TEST_REPO_PATH or <data-dir>/test-repo)
  --backup-dir <dir>       Backup destination (default BACKUP_DIR or dirname(DB_PATH)/backups)
  --retention <n>          Backups to keep for backup command (default BACKUP_RETENTION or 7)
  --dry-run                Verify backup and restore targets without writing (restore)
  --force                  Override target lock check / safety snapshot requirement (restore)
  --json                   Print JSON summary (default)
  --help                   Show this help

Environment: DATA_DIR, DB_PATH, ARTIFACTS_DIR, TEST_REPO_PATH, BACKUP_DIR, BACKUP_RETENTION
`;
}

export async function runBackupCli(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  stdout: (text: string) => void = (text) => process.stdout.write(text),
): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseBackupCliArgs(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (parsed.flags.get('help') || !parsed.command) {
    stdout(usage());
    return parsed.flags.get('help') ? 0 : 1;
  }

  const common = {
    dataDir: flagString(parsed, 'data-dir'),
    dbPath: flagString(parsed, 'db-path'),
    artifactsDir: flagString(parsed, 'artifacts-dir'),
    testRepoPath: flagString(parsed, 'test-repo-path'),
    backupDir: flagString(parsed, 'backup-dir'),
    env,
  };

  try {
    if (parsed.command === 'backup') {
      const retentionFlag = flagString(parsed, 'retention');
      const retention =
        retentionFlag !== undefined ? Number(retentionFlag) : undefined;
      const result: BackupResult = await createBackup({
        ...common,
        ...(retention !== undefined ? { retention } : {}),
        onWarning: (message) => process.stderr.write(`warning: ${message}\n`),
      });
      stdout(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    if (parsed.command === 'restore') {
      const backupPath =
        parsed.positional[0] ||
        flagString(parsed, 'target') ||
        flagString(parsed, 'backup') ||
        flagString(parsed, 'source');
      if (!backupPath) {
        throw new Error('restore requires a backup path (positional or --target <backupDir>)');
      }
      const result: RestoreResult = await restoreBackup({
        ...common,
        backupPath,
        dryRun: Boolean(parsed.flags.get('dry-run')),
        force: Boolean(parsed.flags.get('force')),
        onWarning: (message) => process.stderr.write(`warning: ${message}\n`),
      });
      stdout(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    throw new Error(`Unknown command: ${parsed.command}`);
  } catch (error) {
    process.stderr.write(
      `Backup/restore failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const code = await runBackupCli(process.argv.slice(2));
  process.exitCode = code;
}

// Keep exporting path resolution for documentation/tests that inspect defaults.
export { resolveBackupPaths };
