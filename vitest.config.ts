import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Integration tests spawn fake Pi/git/Playwright subprocesses and can exceed
    // the 5s default when test files run in parallel on a busy host.
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
