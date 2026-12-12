# Ainella

Local QA agent for one developer and one trusted TypeScript Playwright repository. The MCP server accepts actions and the React dashboard displays local results. This is a development preview.

## Download the Docker image

The [publish workflow](https://github.com/festoinc/ainella/actions/workflows/docker.yml) builds Linux amd64 images on main and checks Chromium and server startup. Download the [latest release](https://github.com/festoinc/ainella/releases/latest) without a registry login. Run these commands in the repository directory after configuring .env as described below.

```sh
release=https://github.com/festoinc/ainella/releases/latest/download
curl -fLO "$release/ainella-linux-amd64.tar.gz"
curl -fLO "$release/SHA256SUMS"
sha256sum -c SHA256SUMS
docker load -i ainella-linux-amd64.tar.gz
docker compose up -d --no-build --pull never
```

The workflow also pushes `ghcr.io/festoinc/ainella:latest` and a tag matching the full Git commit SHA. Registry access depends on package visibility.

## Start

Copy .env.example to .env and supply a long random AINELLA_ACCESS_TOKEN, AI_MODEL and matching provider credential. Supported AI_PROVIDER values are openai (OPENAI_API_KEY), anthropic (ANTHROPIC_API_KEY), google (GOOGLE_GENERATIVE_AI_API_KEY), opencode-go (OPENCODE_GO_API_KEY) and compatible (AI_BASE_URL and AI_API_KEY). GIT_TOKEN is optional for public reads and uses HTTPS Basic authentication with username x-access-token. Supply QA_ variables for disposable staging credentials.

Run `docker compose up --build`. Open http://localhost:3000 and enter the token. Configure your Streamable HTTP MCP client with http://localhost:3000/mcp and an Authorization header containing Bearer followed by a space and your token. Use a secret reference in the client.

For local development use Node 24, Git, npm and Chromium. Run npm ci, npx playwright install chromium, npm run build and then `node --env-file=.env --import tsx src/server.ts`. On Linux export PLAYWRIGHT_BROWSERS_PATH pointing to your browser cache before launching so spawned tests find Chromium. Use localhost only. Data persists in .local or the two Docker volumes.

## OpenCode Go

Set these entries in .env and recreate the container with `docker compose up -d --build`.

```dotenv
AI_PROVIDER=opencode-go
AI_MODEL=kimi-k3
OPENCODE_GO_API_KEY=your-go-key
```

Choose a bare model ID from the [Go model list](https://opencode.ai/inference/go/v1/models). Ainella uses the [Go Chat Completions endpoint](https://opencode.ai/docs/console/go/) via the Vercel AI SDK, identifies itself as Ainella and keeps one session ID per job across steps and resumes. AI_BASE_URL and AI_API_KEY are ignored for this provider.

## MCP walkthrough

Poll job_status with the returned jobId as id. Check output and error separately from job completion. Calls with partial setup data can be followed by another setup_project call.

1. Call setup_repository with a clean HTTPS url. Empty remotes get a starter framework. Use one persistent workspace per remote.
2. Call setup_project with a config object like the following. All configured origins must be approved, including any external login or resource origins. Only GET, HEAD and OPTIONS are enabled for agent exploration by default. Allow additional methods only on disposable test environments.

```json
{"config":{"name":"Store","description":"Example store","environments":{"staging":{"webUrl":"https://staging.example.org","apiUrl":"https://api.staging.example.org","allowedMethods":["POST"]}},"roles":{"customer":{"credentialsRef":"QA_CUSTOMER_PASSWORD"}},"policies":{"realPayments":false},"features":["Checkout"]}}
```

3. Call test_planning with objective and environment. Use test_list with an optional query. Scenarios live under .ainella/scenarios in Git.
4. Call test_implementation or test_run with id, objective and environment. Tests need a .spec.ts filename and the scenario ID in the test title. Automated runs use the repository's TypeScript, lint and Playwright tooling. Manual and evaluation runs use agent actions. Evaluation YAML needs evaluation.passingScore and evaluation.criteria with name, description and positive weight. Use job_resume with id and answer for human observations.
5. Review repository_status and repository_diff. Auto-commit is enabled by default. Disable via project_settings with autoCommit false and use repository_commit explicitly. Task branches build on the current checkout. Call repository_push without arguments to preview. Only after reviewing the branch and commits and obtaining the developer's approval, call again with confirm set to the preview token within five minutes. The MCP client is responsible for collecting human approval. No automatic merges. Sync only supports fast forwards.
6. Use coverage_analyze with an objective for model suggestions. Dashboard gap counts compare configured features with scenarios and automated references with indexed file paths.

## Trust boundaries

Use only trusted repositories, code, models and operators in a disposable isolated environment. Generated tests, project configuration and lint commands execute code with workspace access. This version does not sandbox that code or enforce browser network rules on child processes. Enforce egress restrictions externally. Project business rules guide the model and are not comprehensive execution controls. Do not configure production systems or real payment credentials.

Never supply secrets in MCP arguments, URLs, scenarios or project files. Model requests may include source, page content and API responses. Redaction and screenshot masking are best effort. Local job history and screenshots can contain sensitive data. Limit access and manage retention manually. Only the latest browser screenshot per job is served. Review changes carefully before publishing. Failed work may leave a dirty checkout requiring manual recovery in the workspace volume.

## Development

Run npm run check, npm run build and npm test. TEST_INSTALL=1 npm test additionally installs dependencies into a temporary test repository and runs a generated UI/API test. The integration fixture uses a real Chromium session, temporary Git remote and local scripted AI endpoint.

Apache-2.0. See LICENSE.
