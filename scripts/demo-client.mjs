import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const url = process.env.MCP_URL || 'http://localhost:8787/mcp';
const token = process.env.MCP_AUTH_TOKEN || 'demo-token';

const client = new Client({ name: 'demo-client', version: '1.0.0' });
const transport = new StreamableHTTPClientTransport(new URL(url), {
  requestInit: { headers: { Authorization: `Bearer ${token}` } },
});

await client.connect(transport);

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) {
    throw new Error(`${name} failed: ${result.content?.[0]?.text || 'unknown error'}`);
  }
  const text = result.content?.[0]?.text || '{}';
  return JSON.parse(text);
}

async function submitAndWait(name, args) {
  const created = await call(name, args);
  console.log(`→ ${name}: ${created.request_id} (${created.status})`);
  const done = await call('wait_for_request', {
    request_id: created.request_id,
    timeout_seconds: 30,
  });
  console.log(`← ${done.status}${done.summary ? ` — ${done.summary}` : ''}`);
  if (done.status !== 'approved') {
    throw new Error(`Request ${created.request_id} ended as ${done.status}: ${done.error || ''}`);
  }
  return { requestId: created.request_id, done };
}

console.log(`Connected to ${url}\n`);

const demoDocs = [
  {
    title: 'Demo Notes API README',
    source: 'README.md',
    content:
      '# Demo Notes API\n\nA tiny in-memory Notes API exposing GET /health, GET /notes, POST /notes, GET /notes/:id and DELETE /notes/:id.',
  },
  {
    title: 'Notes API Contract',
    source: 'docs/API.md',
    content:
      '# Notes API Contract\n\nPOST /notes requires a non-empty title and returns 201 Created. Empty or whitespace-only titles return 422 Unprocessable Entity. GET /notes returns 200 OK with a JSON array newest first. DELETE /notes/:id returns 204 No Content or 404 Not Found.',
  },
];

const plan = await submitAndWait('plan_scenario', {
  mode: 'tdd',
  request: 'Plan note creation and validation behavior',
  docs: demoDocs,
});

const scenarios = await call('list_scenarios', { mode: 'tdd' });
const fresh = scenarios.scenarios.filter(
  (s) => s.sourceRequestId === plan.requestId && s.coverage === 'uncovered',
);
if (fresh.length > 0) {
  await submitAndWait('create_test', {
    scenario_ids: [fresh[0].id],
    instructions: 'Add a focused test for the documented behavior',
  });
  await submitAndWait('plan_scenario', {
    mode: 'tdd',
    scenario_ids: [fresh[0].id],
    request: 'Refine the first documented scenario using the supplied docs',
    docs: demoDocs,
  });
}

const currentDescription = await call('get_project_description', {});
console.log(
  `→ get_project_description: ${currentDescription.project_name} (updated ${currentDescription.description_updated_at || 'never'})`,
);

await submitAndWait('update_project_description', {
  raw_input:
    'My Notes App\n- manage personal notes\n- expose a small JSON API\nMust reject empty titles\nBuilt with Node and SQLite\nTest with npm test',
});

const updatedDescription = await call('get_project_description', {});
console.log(
  `→ get_project_description after update: ${updatedDescription.project_name} (updated ${updatedDescription.description_updated_at || 'never'})`,
);

console.log('\nDemo calls complete. Refresh the dashboard to see the new scenarios, current project description and latest-only update.');
await client.close();
