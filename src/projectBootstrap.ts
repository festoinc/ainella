import type { Config } from './config.js';
import { createProject, getFirstProject, type Db } from './db.js';

/**
 * Clean single-project bootstrap: create one neutral project on an empty
 * database. Existing databases are left untouched.
 */
export function ensureDefaultProject(db: Db, config: Config): boolean {
  const existing = getFirstProject(db);
  if (existing) return false;
  createProject(db, {
    name: config.projectName || 'My Project',
    descriptionMd: '',
    descriptionContent: {},
    config: {
      defaultBranch: 'main',
      testCommand: config.testCommand,
      testTimeoutSeconds: config.testTimeoutSeconds,
      testEnvKeys: [],
    },
  });
  return true;
}
