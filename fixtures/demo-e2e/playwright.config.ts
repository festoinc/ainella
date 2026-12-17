import { defineConfig, devices } from '@playwright/test';
import { playwrightJsonOutputFile } from './helpers/playwright-report';

const jsonOutputFile = playwrightJsonOutputFile();

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: jsonOutputFile
    ? [['list'], ['json', { outputFile: jsonOutputFile }]]
    : [['list']],
  use: {
    headless: true,
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
  },
  outputDir: 'test-results',
});
