# Contributing to Ainella

Use Node 24, Git and npm. Run npm ci and npx playwright install chromium before development. Keep MCP actions in the server, repository and storage operations in core, and model operations in the agent. Dashboard changes must remain read-only.

Run npm run check, npm run build and npm test. For changes to repository onboarding, test generation or execution, also run TEST_INSTALL=1 npm test with registry access. Use temporary repositories, synthetic credentials and local test applications. Never include a real checkout, traces, tokens or local database in a contribution.

Submit a focused change with a description of observable behavior, test results and any limitations. Document new settings in .env.example and README.md.
