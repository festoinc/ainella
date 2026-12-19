# Ainella — Professional QA, Isolated From Your Code Agents

**Ainella is an autonomous AI QA manager that tests your application thoroughly — without letting your coding agent bend the tests to make them green.**

Give it a managerial task like *“do a positive and negative login flow”* and Ainella investigates the live app, plans scenarios, writes and runs real browser/API tests, gets an independent architect review, and reports the evidence in a clean operations dashboard.

## Why teams use Ainella

### QA that stays independent
When the same coding agent writes both the feature and the tests, there is always pressure to adjust assertions, weaken checks, or “make it green.” Ainella puts QA in a separate, isolated loop:

- Workers and reviewers run in a dedicated E2E test repository with **no application source code** exposed to them.
- Your coding agent never edits the tests, reviews, or delivery result directly; it submits work through MCP.
- A fresh-session architect independently reviews every result before anything is approved.
- Only approved work is delivered; rejected or failed work never reaches your base branch.

The result is honest QA evidence you can trust — not tests that were rewritten until they passed.

### Managerial interface, not test scripting
You do not need to specify CSS selectors, routes, waits, or Playwright code. Talk to Ainella like a QA manager:

- Describe the business flow, desired outcome, and acceptance criteria.
- Ask for positive, negative, edge-case, or exploratory coverage in plain language.
- Call the built-in `how_to_use_this_app` guide for the manager-friendly way to work.
- Keep durable business context in the project description with the latest-only project description tools.

Ainella owns the technical investigation and implementation. You own the quality goals.

### Batteries-included QA toolkit — fast to set up
Ainella packages the basic QA tools teams usually spend days wiring together:

- Ready-to-run Docker image with **Playwright + Chromium**, worker, architect, and dashboard
- Remote **MCP** endpoint for your agents and workflows
- **SQLite** queue with retries, review-gated delivery, crash recovery, and idempotency
- Scenario planning for both **TDD** (documentation-driven) and **Direct Testing** (live app investigation)
- Test Assets editor for target URLs and runtime credentials
- Settings for allowed test hosts with SSRF protections
- Artifact/log viewer, live updates, filters, and an operations/health view
- Backups, schema migrations, public GHCR image, and CI/CD out of the box

### Built for real QA workflows
- **Scenarios and coverage tracking** so you always know what is covered, failing, or unknown.
- **Evidence for every request**: worker output, test runs, reviews, artifacts, and delivered commits.
- **Flexible delivery**: review-gated local fast-forward merge or non-force push to a pre-existing remote.
- **Production-minded**: authentication, secret redaction, hardened containers, health/status endpoints, backups, and operational runbooks.
- **Managerial project memory**: important rules, terminology, constraints, and discoveries from work can be saved to the main project description for future QA.

## How it works

1. **Tell Ainella what matters** — submit a managerial task through MCP (planned by scenario, tests, or project context).
2. **Ainella investigates and plans** — for TDD it uses your documentation; for Direct Testing it explores the live application through configured test assets and records observed behavior.
3. **Ainella writes and runs tests** — Playwright tests are executed by the manager, results are parsed, and links to scenarios are validated.
4. **An independent architect reviews** — fresh-session review checks quality, evidence, credential safety, and fidelity; retries happen automatically when needed.
5. **Approved work is delivered and visible** — results, artifacts, reviews, coverage, and delivery status appear in the dashboard.

## Ideal for

- Teams using AI coding agents who want an independent QA gate
- QA engineers who want repeatable browser and API coverage without hand-writing every test
- Projects that need a self-hosted QA control plane with auditability and safe secret handling

## Documentation

Start with these two guides:

- **[Installation Guide](docs/INSTALLATION.md)** — complete setup process for Docker/demo, production/GHCR, local development, remote delivery, and details for every environment variable.
- **[Technical Details & Architecture](docs/TECH_DETAILS.md)** — MCP tools, worker/architect pipeline, persistence/schema, security/isolation boundaries, delivery modes, observability, testing, and limitations.

More operational references:

- [Production Deployment Guide](docs/PRODUCTION_DEPLOYMENT.md)
- [Security Review](docs/SECURITY_REVIEW.md)
- [Production Launch Checklist](docs/LAUNCH_CHECKLIST.md)

## License

Copyright © 2026 **Anatolii Fesiuk**.

Ainella is source-available under the **Elastic License 2.0 (ELv2)**. See [LICENSE](LICENSE) for the full license text.
