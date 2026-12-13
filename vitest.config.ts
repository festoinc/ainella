import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Cycle artifacts (exported customer repositories, failure snapshots) live
    // under .local and must never be collected as Ainella's own tests.
    include: ["tests/**/*.test.ts"],
    exclude: ["node_modules/**", ".local/**", "ui/**"],
  },
});
