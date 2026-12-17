import { collectConfigSecretValues, loadConfig, loadEnvFile } from './config.js';
import { openDb } from './db.js';
import { configureLogger, logger } from './logger.js';
import { seedDemoIfConfigured } from './seed.js';

loadEnvFile();
const config = loadConfig();
configureLogger({
  level: config.logLevel,
  format: config.logFormat,
  secrets: collectConfigSecretValues(config),
});
const db = openDb(config.dbPath);
const seeded = seedDemoIfConfigured(db, config);
if (seeded) {
  logger.info('Seeded demo data', { event: 'seed_completed', seeded: true });
} else if (!config.seedDemo) {
  logger.info('SEED_DEMO is disabled; nothing seeded', { event: 'seed_completed', seeded: false });
} else {
  logger.info('Database already contains a project; nothing seeded', {
    event: 'seed_completed',
    seeded: false,
  });
}
db.close();
