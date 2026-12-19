# E2E Test Repository Template

This directory is the dedicated E2E test repository template used by Pi workers and architect reviews.

- Tests live in `tests/`.
- `helpers/test-assets.ts` loads `test_assets.yaml`.
- `test_assets.yaml` is copied per workspace and must never be committed.
- Application source code is intentionally absent from this repository.

Playwright writes a machine-readable JSON report to `PLAYWRIGHT_JSON_OUTPUT_FILE` when the manager sets it; console output still uses the `list` reporter.
