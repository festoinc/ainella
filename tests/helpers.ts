import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Config } from '../src/config.js';
import { DEFAULT_TEST_ASSET_ALLOWED_HOSTS } from '../src/security.js';
import { createRuntime, type Runtime } from '../src/runtime.js';
import { installTestFixture } from './fixture.js';

export const FAKE_PI_PATH = path.resolve('tests/fake-pi.mjs');
export const TEMPLATE_PATH = path.resolve('fixtures/e2e-template');

// Keep tests self-contained in clean checkouts/CI where fixture dependencies are
// not installed (fixtures/e2e-template/node_modules is gitignored). The manager links
// this directory into workspaces; an empty placeholder is enough for unit tests.
fs.mkdirSync(path.join(TEMPLATE_PATH, 'node_modules'), { recursive: true });
export const TEST_UI_USERNAME = 'admin';
export const TEST_UI_PASSWORD = 'test-ui-password-secret';

export function basicAuthHeader(
  username = TEST_UI_USERNAME,
  password = TEST_UI_PASSWORD,
): string {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

export function authHeaders(
  extra: Record<string, string> = {},
  username = TEST_UI_USERNAME,
  password = TEST_UI_PASSWORD,
): Record<string, string> {
  return { authorization: basicAuthHeader(username, password), ...extra };
}

export const cleanups: Array<() => Promise<void> | void> = [];

export interface CapturedLogs {
  lines: string[];
  stream: { write: (chunk: string) => void };
}

export function createLogCapture(): CapturedLogs {
  const lines: string[] = [];
  return {
    lines,
    stream: {
      write: (chunk: string) => {
        for (const line of String(chunk).split(/\r?\n/)) {
          if (line.trim()) lines.push(line);
        }
      },
    },
  };
}

export function makeConfig(overrides: Partial<Config> = {}): { config: Config; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ainella-test-'));
  const testRepoPath = path.join(dir, 'test-repo');
  const config: Config = {
    port: 0,
    uiUsername: TEST_UI_USERNAME,
    uiPassword: TEST_UI_PASSWORD,
    mcpAuthToken: 'test-token',
    allowInsecureMcp: false,
    nodeEnv: 'test',
    testAssetAllowedHosts: ['test-app', ...DEFAULT_TEST_ASSET_ALLOWED_HOSTS],
    testAssetAllowedHostsSource: 'env',
    dbPath: path.join(dir, 'manager.sqlite'),
    artifactsDir: path.join(dir, 'artifacts'),
    publicDir: path.resolve('public'),
    piProvider: 'opencode-go',
    piModel: 'deepseek-v4.1-flash',
    piProviderApiKey: 'pi-test-provider-key-secret',
    piCommand: FAKE_PI_PATH,
    piSessionDir: path.join(dir, 'pi-sessions'),
    piWorkerTimeoutSeconds: 30,
    piArchitectTimeoutSeconds: 30,
    architectProcessAttempts: 2,
    testCommand: `node -e "console.log('fake test suite passed')"`,
    testTimeoutSeconds: 10,
    testEnvKeys: [],
    testEnvFile: '',
    testRepoPath,
    testRepoTemplatePath: TEMPLATE_PATH,
    testAssetsPath: path.join(testRepoPath, 'test_assets.yaml'),
    workspaceRoot: path.join(dir, 'workspaces'),
    reviewWorkspaceRoot: path.join(dir, 'review-workspaces'),
    workerConcurrency: 1,
    workerEnabled: false,
    workerPollMs: 20,
    maxAttempts: 3,
    projectName: 'My Project',
    deliveryMode: 'local',
    testRepoRemoteUrl: '',
    testRepoBaseBranch: 'main',
    testRepoSshKeyPath: '',
    testRepoSshKnownHostsPath: '',
    gitSshCommand: '',
    gitAuthorName: 'Remote AI Manager',
    gitAuthorEmail: 'ai-manager@example.local',
    logLevel: 'silent',
    logFormat: 'json',
    trustProxy: false,
    rateLimitEnabled: true,
    rateLimitMcpPerMinute: 120,
    rateLimitApiPerMinute: 300,
    rateLimitTestAssetsWritesPerMinute: 30,
    rateLimitSettingsWritesPerMinute: 30,
    ...overrides,
  };
  fs.mkdirSync(dir, { recursive: true });
  return { config, dir };
}

export function resetFakePiEnv(): void {
  process.env.FAKE_PI_MODE = 'success';
  delete process.env.FAKE_PI_PID_FILE;
  delete process.env.FAKE_PI_STATE_FILE;
  delete process.env.FAKE_PI_ENV_OUT;
  delete process.env.FAKE_PI_ENV_DIR;
  delete process.env.FAKE_PI_ARCHITECT_PLAN_FILE;
  delete process.env.FAKE_PI_ARCHITECT_STATE_FILE;
  delete process.env.FAKE_PI_ARCHITECT_MODE;
  delete process.env.FAKE_PI_ARCHITECT_PID_FILE;
  delete process.env.FAKE_PI_CONCURRENCY;
}

export async function createTestRuntime(
  overrides: Partial<Config> = {},
  options: { fixture?: boolean } = {},
): Promise<{ runtime: Runtime; dir: string; config: Config }> {
  const { config, dir } = makeConfig(overrides);
  const runtime = createRuntime(config);
  if (options.fixture !== false) {
    installTestFixture(runtime.db, config);
  }
  cleanups.push(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { runtime, dir, config };
}

const FETCH_BLOCKED_PORTS = new Set<number>([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87,
  95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139,
  143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548,
  554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659,
  4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080,
]);

export async function startServer(runtime: Runtime): Promise<string> {
  const server = http.createServer(runtime.app);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    if (!FETCH_BLOCKED_PORTS.has(address.port)) {
      cleanups.push(async () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          // Drop any lingering keep-alive/SSE sockets so tests never hang on teardown.
          server.closeAllConnections?.();
        }),
      );
      return `http://127.0.0.1:${address.port}`;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  throw new Error('Unable to bind a fetch-compatible test port');
}

export async function connectMcp(
  base: string,
  token = 'test-token',
): Promise<{
  call: (name: string, args: Record<string, unknown>) => Promise<any>;
  callRaw: (name: string, args: Record<string, unknown>) => Promise<any>;
  listTools: () => Promise<any>;
}> {
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  cleanups.push(async () => {
    await client.close();
  });
  const callRaw = async (name: string, args: Record<string, unknown>): Promise<any> => {
    return client.callTool({ name, arguments: args });
  };
  const call = async (name: string, args: Record<string, unknown>): Promise<any> => {
    const result = await callRaw(name, args);
    const content = result.content?.[0];
    const text = content && 'text' in content ? content.text : '{}';
    return JSON.parse(text);
  };
  return { call, callRaw, listTools: () => client.listTools() };
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export async function runCleanups(): Promise<void> {
  while (cleanups.length) {
    const cleanup = cleanups.pop()!;
    await cleanup();
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
