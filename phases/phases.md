# Production Roadmap

| Phase | Name | Status | Description |
| --- | --- | --- | --- |
| 1 | Initial Foundation | Done | Remote MCP, SQLite queue, mock worker/architect, scenario coverage, read-only UI and Docker stack. |
| 2 | Real Pi Worker Execution | Done | Replace the mock worker with a real Pi agent adapter, prompts, isolated workspaces, structured results and execution timeouts. |
| 3 | Real Architect Review Loop | Done | Run a fresh-session Pi architect, validate structured verdicts, feed review feedback into automatic retries and handle failures/cancellation. |
| 4 | Planning Modes & Project Context | Done | Implement real TDD document-driven planning, Direct Testing app investigation, UI/API scenario classification and latest-only project description. |
| 5 | Test Execution & Coverage | Done | Execute project test commands with per-project test env vars, parse results, validate scenario-to-test links and update coverage accurately. |
| 6 | Git & Delivery Modes | Done | Add isolated worktrees and branches, local delivery and approved remote pushes with global delivery mode. |
| 7 | Security & Isolation | Done | Harden secrets, sandboxing, resource limits, safe Direct Testing, workspace boundaries, auth and project allowlists. |
| 8 | Production MCP & API | Done | Add validation, idempotency, pagination, structured errors, rate limits, observability and crash/restart recovery. |
| 9 | Production UI & Operations | Done | Basic-auth UI, artifact/log viewers, SSE live updates with polling fallback, filtering/pagination and operational health views. |
| 10 | Multi-Project Configuration | Done (no changes needed) | Single-project model intentionally retained. |
| 11 | Deployment & Production Launch | Done | Add CI/CD, production deployment, backups and migrations, load/failure testing, security review and launch checklist. |
| 12 | Settings & UI-Managed Allowed Hosts | Done | Add Settings tab and persistent add/delete of test-asset allowed hosts applied dynamically to validation and workspaces. |
| 13 | Project Description Lifecycle | Done | Add MCP read tool, rename save→update description tool/kind, and encourage saving important work discoveries to the main description. |
| 14 | Legacy Asset Removal & Clean Bootstrap | Done | Remove legacy fixtures, seed data, modes/defaults/credentials, client and instructions; add clean generic single-project bootstrap and regression guards. |

Phase 14 is complete; see `phase_14_remove_demo.md` for the plan and `phase_14_report.md` for the completion report.
