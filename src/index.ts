import http from 'node:http';
import { loadConfig, loadEnvFile } from './config.js';
import { logger } from './logger.js';
import { createRuntime } from './runtime.js';

loadEnvFile();
const config = loadConfig();
const runtime = createRuntime(config);

const server = http.createServer(runtime.app);

server.listen(config.port, () => {
  logger.info('Remote AI Manager listening', {
    event: 'server_started',
    port: config.port,
    dashboard_path: '/ui',
    mcp_path: '/mcp',
    provider: config.piProvider,
    model: config.piModel,
    deliveryMode: config.deliveryMode,
    providerKeyConfigured: Boolean(config.piProviderApiKey),
  });
  runtime.startWorker();
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('Shutdown signal received', { event: 'shutdown_signal', signal });
  server.close();
  await runtime.stop();
  logger.info('Shutdown complete', { event: 'shutdown_complete', signal });
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
