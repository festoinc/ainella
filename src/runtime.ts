import type { Express } from 'express';
import { createApp } from './app.js';
import { validateProductionGuard, type Config } from './config.js';
import { openDb, openReadOnlyDb, type Db } from './db.js';
import { ensureDefaultProject } from './projectBootstrap.js';
import { ensureTestRepo } from './workspace.js';
import { createAgentRunner, Worker } from './worker.js';
import { configureLoggerFromConfig, logger } from './logger.js';
import { LiveEventBus } from './liveEvents.js';
import {
  getEffectiveAllowedHosts,
  initializeAllowedHosts,
  readPersistedAllowedHosts,
} from './allowedHosts.js';

export interface Runtime {
  config: Config;
  db: Db;
  readDb: Db;
  worker: Worker;
  liveEvents: LiveEventBus;
  app: Express;
  startWorker: () => void;
  stop: () => Promise<void>;
}

export function createRuntime(config: Config): Runtime {
  validateProductionGuard(config);
  if (!config.uiUsername || !config.uiPassword) {
    throw new Error('UI_USERNAME and UI_PASSWORD (or UI_PASSWORD_FILE) are required at startup');
  }
  if (!config.mcpAuthToken && !config.allowInsecureMcp) {
    throw new Error(
      'MCP_AUTH_TOKEN (or MCP_AUTH_TOKEN_FILE) is required at startup unless ALLOW_INSECURE_MCP=true',
    );
  }
  const db = openDb(config.dbPath);
  const previousProvider = config.testAssetAllowedHostsProvider;
  try {
    // Resolve/seed the persisted allowlist after DB open/migrations and before
    // validating or initializing the canonical test_assets.yaml.
    initializeAllowedHosts(db, config);
    config.testAssetAllowedHostsProvider = () => {
      const persisted = readPersistedAllowedHosts(db);
      if (persisted === null) {
        throw new Error('Persisted allowed_hosts setting is missing; restart the manager to re-initialize it');
      }
      return persisted;
    };
    // Ensure config snapshot stays aligned with persisted authority.
    config.testAssetAllowedHosts = getEffectiveAllowedHosts(config);
    ensureDefaultProject(db, config);
    ensureTestRepo(config);
  } catch (error) {
    config.testAssetAllowedHostsProvider = previousProvider;
    try {
      db.close();
    } catch {
      // ignore close failure during startup error
    }
    throw error;
  }
  const readDb = openReadOnlyDb(config.dbPath);
  configureLoggerFromConfig(config);
  const runner = createAgentRunner(config);
  const liveEvents = new LiveEventBus();
  const worker = new Worker(db, runner, config, liveEvents);
  const app = createApp({ db, readDb, config, worker, liveEvents });
  app.locals.liveEvents = liveEvents;

  return {
    config,
    db,
    readDb,
    worker,
    liveEvents,
    app,
    startWorker: () => worker.start(),
    stop: async () => {
      // Close authenticated live streams first so shutdown never hangs on SSE clients.
      liveEvents.closeAll();
      await worker.stop();
      try {
        const limiter = (app.locals as { rateLimiter?: { dispose?: () => void } }).rateLimiter;
        limiter?.dispose?.();
      } catch {
        // ignore limiter cleanup failures
      }
      try {
        readDb.close();
      } catch {
        // ignore
      }
      try {
        db.close();
      } catch {
        // ignore
      }
      logger.info('Runtime stopped', { event: 'runtime_stopped' });
    },
  };
}
