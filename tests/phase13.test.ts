import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CURRENT_SCHEMA_VERSION,
  SCHEMA_VERSION_HISTORY,
  addEvent,
  addReview,
  createProject,
  createRequest,
  createRequestIdempotent,
  getArtifacts,
  getEvents,
  getFirstProject,
  getProject,
  getRequest,
  getReviews,
  getSchemaVersion,
  listRequests,
  openDb,
  persistArtifacts,
  type SchemaMigrationEvent,
} from '../src/db.js'
import { REQUEST_KINDS } from '../src/errors.js'
import { fingerprintRequestArguments } from '../src/idempotency.js'
import { ResultValidationError, validateWorkerResult } from '../src/result.js'
import { HOW_TO_USE_AINELLA } from '../src/usageGuide.js'
import { kindLabel } from '../web/src/lib/api.js'
import {
  authHeaders,
  cleanups,
  connectMcp,
  createTestRuntime,
  resetFakePiEnv,
  runCleanups,
  startServer,
} from './helpers.js'

beforeEach(() => {
  resetFakePiEnv()
})

afterEach(async () => {
  resetFakePiEnv()
  await runCleanups()
})

function tempDir(prefix = 'ainella-phase13-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function captureFile(envDir: string, role: 'worker' | 'architect', sessionId: string): any {
  const file = path.join(envDir, `${role}-${sessionId}.json`)
  expect(fs.existsSync(file), `missing capture ${file}`).toBe(true)
  return JSON.parse(fs.readFileSync(file, 'utf8')) as any
}

function historyRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: 'req_test_description_update',
    projectId: 'prj_test',
    kind: 'update_project_description',
    mode: null,
    input: { raw_input: 'plain notes' },
    attempt: 1,
    maxAttempts: 1,
    ...overrides,
  } as any
}

function historyContext() {
  return {
    project: { id: 'prj_test' } as any,
    scenarios: [],
    testLinks: [],
    reviews: [],
  }
}

describe('Phase 13 get_project_description', () => {
  it('returns the seeded current description/content/timestamps read-only with no request/event side effects or secrets', async () => {
    const { runtime, config } = await createTestRuntime({ workerEnabled: false })
    const base = await startServer(runtime)
    const { call, listTools } = await connectMcp(base)

    const requestCountBefore = (
      runtime.db.prepare('SELECT COUNT(*) AS count FROM requests').get() as { count: number }
    ).count
    const eventCountBefore = (
      runtime.db.prepare('SELECT COUNT(*) AS count FROM request_events').get() as { count: number }
    ).count

    const tools = (await listTools()).tools as any[]
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    expect(byName.has('get_project_description')).toBe(true)
    expect(byName.has('update_project_description')).toBe(true)
    expect(byName.has('save_project_description')).toBe(false)
    expect(
      Object.keys((byName.get('get_project_description') as any).inputSchema.properties || {}),
    ).toEqual([])
    expect(
      Object.keys((byName.get('update_project_description') as any).inputSchema.properties || {}),
    ).toEqual(expect.arrayContaining(['raw_input', 'idempotency_key']))

    const before = await call('get_project_description', {})
    expect(before.project_id).toBe('prj_demo_notes')
    expect(before.project_name).toBe('Demo Notes API')
    expect(before.description_md).toContain('# Demo Notes API')
    expect(before.description_md).toContain('Must reject empty or whitespace-only titles')
    expect(before.description_content).toMatchObject({
      summary: 'A small notes API used to demonstrate the Remote AI Manager workflow.',
      goals: ['Create, list, read and delete notes', 'Reject invalid note titles'],
      constraints: ['Must reject empty or whitespace-only titles', 'Must never return another tenant note'],
    })
    expect(typeof before.description_updated_at).toBe('string')
    expect(Number.isNaN(Date.parse(before.description_updated_at))).toBe(false)
    expect(typeof before.updated_at).toBe('string')
    expect(Number.isNaN(Date.parse(before.updated_at))).toBe(false)
    expect(Object.keys(before).sort()).toEqual([
      'description_content',
      'description_md',
      'description_updated_at',
      'project_id',
      'project_name',
      'updated_at',
    ])

    const serialized = JSON.stringify(before)
    for (const secret of [
      config.mcpAuthToken,
      config.uiPassword,
      config.piProviderApiKey,
      'demo-password',
      'demo-token',
    ]) {
      expect(serialized).not.toContain(secret)
    }
    expect(serialized).not.toContain('test_assets.yaml')

    // Read-only: repeated reads are identical and create no requests/events/work.
    const again = await call('get_project_description', {})
    expect(again).toEqual(before)
    expect(
      (runtime.db.prepare('SELECT COUNT(*) AS count FROM requests').get() as { count: number })
        .count,
    ).toBe(requestCountBefore)
    expect(
      (runtime.db.prepare('SELECT COUNT(*) AS count FROM request_events').get() as { count: number })
        .count,
    ).toBe(eventCountBefore)
  })

  it('returns structured NOT_FOUND when no project is configured', async () => {
    const { runtime } = await createTestRuntime({ seedDemo: false, workerEnabled: false })
    expect(getFirstProject(runtime.db)).toBeNull()
    const base = await startServer(runtime)
    const { call, callRaw } = await connectMcp(base)

    const missing = await call('get_project_description', {})
    expect(missing.error.code).toBe('NOT_FOUND')
    expect(missing.error.message).toMatch(/No project configured/i)
    expect(missing.request_id).toBeUndefined()

    const raw = await callRaw('get_project_description', {})
    expect(raw.isError).toBe(true)
    const envelope = JSON.parse(raw.content[0].text)
    expect(envelope).toEqual(missing)

    expect(
      (runtime.db.prepare('SELECT COUNT(*) AS count FROM requests').get() as { count: number })
        .count,
    ).toBe(0)
    expect(
      (runtime.db.prepare('SELECT COUNT(*) AS count FROM request_events').get() as { count: number })
        .count,
    ).toBe(0)
  })
})

describe('Phase 13 update_project_description lifecycle', () => {
  it('queues/approves worker + architect review, replaces latest-only description, and get reflects it', async () => {
    const { runtime, config } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 1,
    })
    const base = await startServer(runtime)
    const { call } = await connectMcp(base)
    runtime.startWorker()

    const seeded = await call('get_project_description', {})
    const firstRaw = 'PHASE13_FIRST_DISCOVERY: Refunds are allowed within 30 days.'
    const first = await call('update_project_description', { raw_input: firstRaw })
    expect(first.status).toBe('queued')
    expect(first.kind).toBe('update_project_description')
    const firstDone = await call('wait_for_request', {
      request_id: first.request_id,
      timeout_seconds: 15,
    })
    expect(firstDone.status).toBe('approved')

    const firstRequest = getRequest(runtime.db, first.request_id)!
    expect(firstRequest.kind).toBe('update_project_description')
    expect((firstRequest.result as any).applied.descriptionUpdated).toBe(true)
    expect((firstRequest.result as any).applied.descriptionVersion).toBeUndefined()

    const afterFirst = await call('get_project_description', {})
    expect(afterFirst.project_id).toBe('prj_demo_notes')
    expect(afterFirst.description_md).toContain('Fake Pi Project Description')
    expect(afterFirst.description_md).toContain(firstRaw)
    expect(afterFirst.description_md).not.toContain('# Demo Notes API')
    expect(afterFirst.description_content.summary).toBe('Fake Pi structured description')
    expect(afterFirst.description_content.rawInput).toBe(firstRaw)
    expect(afterFirst.description_updated_at).toBeTruthy()
    expect(afterFirst.description_updated_at).not.toBe(seeded.description_updated_at)

    const overview1 = (await (
      await fetch(`${base}/api/overview`, { headers: authHeaders() })
    ).json()) as any
    expect(overview1.descriptionVersions).toBeUndefined()
    expect(overview1.project.descriptionMd).toContain(firstRaw)
    expect(overview1.project.descriptionContent.rawInput).toBe(firstRaw)
    expect(overview1.project.descriptionUpdatedAt).toBe(afterFirst.description_updated_at)

    // A second update replaces the single latest-only description entirely.
    const secondRaw = 'PHASE13_SECOND_DISCOVERY: Expired cards must show a plain-language error.'
    const second = await call('update_project_description', { raw_input: secondRaw })
    const secondDone = await call('wait_for_request', {
      request_id: second.request_id,
      timeout_seconds: 15,
    })
    expect(secondDone.status).toBe('approved')
    const afterSecond = await call('get_project_description', {})
    expect(afterSecond.description_md).toContain(secondRaw)
    expect(afterSecond.description_md).not.toContain(firstRaw)
    expect(afterSecond.description_content.rawInput).toBe(secondRaw)
    expect(afterSecond.description_updated_at).not.toBe(afterFirst.description_updated_at)

    const storedProject = getProject(runtime.db, 'prj_demo_notes')!
    expect(storedProject.descriptionMd).toContain(secondRaw)
    expect(storedProject.descriptionMd).not.toContain(firstRaw)
    expect(storedProject.descriptionContent.rawInput).toBe(secondRaw)
    expect(storedProject.descriptionJson).toEqual(storedProject.descriptionContent)
    expect(
      (runtime.db.prepare('SELECT COUNT(*) AS count FROM projects').get() as { count: number })
        .count,
    ).toBe(1)
    expect(
      runtime.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_description_versions'",
        )
        .get(),
    ).toBeUndefined()

    const secondResult = getRequest(runtime.db, second.request_id)!
    expect((secondResult.result as any).applied.descriptionUpdated).toBe(true)
    expect(getEvents(runtime.db, second.request_id).map((event) => event.type)).toContain(
      'approved',
    )
    expect(JSON.stringify(afterSecond)).not.toContain(config.mcpAuthToken)
    expect(JSON.stringify(afterSecond)).not.toContain(config.uiPassword)
  })

  it('validates input, supports idempotency replay/conflict, filters/paginates by the new kind, and removes the old tool', async () => {
    const { runtime } = await createTestRuntime({ workerEnabled: false })
    const base = await startServer(runtime)
    const { call, callRaw, listTools } = await connectMcp(base)

    const tools = (await listTools()).tools as any[]
    expect(tools.some((tool) => tool.name === 'save_project_description')).toBe(false)
    const oldTool = await callRaw('save_project_description', { raw_input: 'old tool' })
    expect(oldTool.isError).toBe(true)
    const oldToolBody = JSON.parse(oldTool.content[0].text)
    expect(oldToolBody.error.code).toBe('NOT_FOUND')

    const requestCount = () =>
      (runtime.db.prepare('SELECT COUNT(*) AS count FROM requests').get() as { count: number })
        .count
    const eventCount = () =>
      (runtime.db.prepare('SELECT COUNT(*) AS count FROM request_events').get() as {
        count: number
      }).count

    const beforeInvalid = requestCount()
    const invalidCases: Array<{ args: Record<string, unknown>; label: string }> = [
      { args: {}, label: 'missing raw_input' },
      { args: { raw_input: '' }, label: 'empty raw_input' },
      { args: { raw_input: '   ' }, label: 'whitespace raw_input' },
      { args: { raw_input: 'x'.repeat(100_001) }, label: 'oversized raw_input' },
      { args: { raw_input: 'valid notes', idempotency_key: '   ' }, label: 'blank key' },
      {
        args: { raw_input: 'valid notes', idempotency_key: 'k'.repeat(201) },
        label: 'oversized key',
      },
    ]
    for (const testCase of invalidCases) {
      const raw = await callRaw('update_project_description', testCase.args)
      expect(raw.isError, testCase.label).toBe(true)
      const body = JSON.parse(raw.content[0].text)
      expect(body.error.code, testCase.label).toBe('VALIDATION_ERROR')
      expect(typeof body.error.message, testCase.label).toBe('string')
    }
    expect(requestCount()).toBe(beforeInvalid)

    const key = 'phase13-idempotent-key'
    const eventsBeforeFirst = eventCount()
    const first = await call('update_project_description', {
      raw_input: 'Idempotent project discovery notes',
      idempotency_key: key,
    })
    expect(first.request_id).toBeTruthy()
    expect(first.status).toBe('queued')
    expect(first.kind).toBe('update_project_description')
    expect(first.idempotent_replay).toBeUndefined()
    expect(requestCount()).toBe(beforeInvalid + 1)
    expect(eventCount()).toBe(eventsBeforeFirst + 1)

    const replay = await call('update_project_description', {
      raw_input: 'Idempotent project discovery notes',
      idempotency_key: key,
    })
    expect(replay.request_id).toBe(first.request_id)
    expect(replay.idempotent_replay).toBe(true)
    expect(replay.status).toBe('queued')
    expect(requestCount()).toBe(beforeInvalid + 1)
    expect(eventCount()).toBe(eventsBeforeFirst + 1)

    const conflict = await call('update_project_description', {
      raw_input: 'Different project discovery notes',
      idempotency_key: key,
    })
    expect(conflict.error.code).toBe('IDEMPOTENCY_CONFLICT')
    expect(conflict.error.details.request_id).toBe(first.request_id)
    expect(conflict.error.details.tool).toBe('update_project_description')
    expect(requestCount()).toBe(beforeInvalid + 1)

    const stored = getRequest(runtime.db, first.request_id)!
    expect(stored.kind).toBe('update_project_description')
    expect(stored.idempotencyKey).toBe(key)
    expect(stored.idempotencyTool).toBe('update_project_description')

    // Add two more update requests so kind filtering + cursor pagination exercise the new kind.
    const second = await call('update_project_description', { raw_input: 'Second discovery notes' })
    const third = await call('update_project_description', { raw_input: 'Third discovery notes' })

    const page1 = await call('list_requests', {
      kind: 'update_project_description',
      limit: 2,
    })
    expect(page1.requests).toHaveLength(2)
    expect(page1.requests.every((request: any) => request.kind === 'update_project_description')).toBe(
      true,
    )
    expect(page1.has_more).toBe(true)
    expect(page1.next_cursor).toBeTruthy()
    const page2 = await call('list_requests', {
      kind: 'update_project_description',
      limit: 2,
      cursor: page1.next_cursor,
    })
    expect(page2.requests).toHaveLength(1)
    expect(page2.has_more).toBe(false)
    expect(page2.next_cursor).toBeNull()
    const listedIds = [...page1.requests, ...page2.requests].map((request: any) => request.request_id)
    expect(new Set(listedIds)).toEqual(new Set([first.request_id, second.request_id, third.request_id]))
    expect(
      listRequests(runtime.db, { kind: 'update_project_description' }).map((request) => request.id),
    ).toEqual(expect.arrayContaining([first.request_id, second.request_id, third.request_id]))

    const httpFiltered = await fetch(
      `${base}/api/requests?kind=update_project_description&limit=100`,
      { headers: authHeaders() },
    )
    expect(httpFiltered.status).toBe(200)
    const httpBody = (await httpFiltered.json()) as any
    expect(httpBody.requests).toHaveLength(3)
    expect(
      httpBody.requests.every((request: any) => request.kind === 'update_project_description'),
    ).toBe(true)

    const invalidKind = await fetch(`${base}/api/requests?kind=save_project_description`, {
      headers: authHeaders(),
    })
    expect(invalidKind.status).toBe(400)
    const invalidKindBody = (await invalidKind.json()) as any
    expect(invalidKindBody.error.code).toBe('VALIDATION_ERROR')
    const invalidMcpKind = await call('list_requests', { kind: 'save_project_description' })
    expect(invalidMcpKind.error.code).toBe('VALIDATION_ERROR')
  })

  it('handles update_project_description in worker/architect prompts and result validation', async () => {
    const { runtime, dir } = await createTestRuntime({
      workerEnabled: true,
      maxAttempts: 1,
    })
    const envDir = path.join(dir, 'env-captures')
    process.env.FAKE_PI_ENV_DIR = envDir
    const base = await startServer(runtime)
    const { call } = await connectMcp(base)
    runtime.startWorker()

    const raw = 'Important discovery: loyalty points expire after 12 months.'
    const submitted = await call('update_project_description', { raw_input: raw })
    const done = await call('wait_for_request', {
      request_id: submitted.request_id,
      timeout_seconds: 15,
    })
    expect(done.status).toBe('approved')

    const workerCapture = captureFile(envDir, 'worker', submitted.request_id)
    expect(workerCapture.requestKind).toBe('update_project_description')
    const workerPrompt = workerCapture.prompt as string
    expect(workerPrompt).toContain('Job: update_project_description.')
    expect(workerPrompt).toContain(raw)
    expect(workerPrompt).toContain('plain-language managerial input')
    expect(workerPrompt).toContain('latest-only')
    expect(workerPrompt).toContain('credentials/secrets')
    expect(workerPrompt).not.toContain('Job: save_project_description')

    const architectCapture = captureFile(
      envDir,
      'architect',
      `architect-${submitted.request_id}-attempt-1`,
    )
    expect(architectCapture.requestKind).toBe('update_project_description')
    const architectPrompt = architectCapture.prompt as string
    expect(architectPrompt).toContain('Review criteria for update_project_description')
    expect(architectPrompt).toContain('latest-only')
    expect(architectPrompt).toContain('plain-language managerial context')
    expect(architectPrompt).toContain('no version numbering')
    expect(architectPrompt).not.toContain('Review criteria for save_project_description')

    // Result validation requires a description for update_project_description.
    expect(() =>
      validateWorkerResult(historyRequest(), { summary: 'missing description' }, historyContext()),
    ).toThrowError(ResultValidationError)
    try {
      validateWorkerResult(historyRequest(), { summary: 'missing description' }, historyContext())
    } catch (error) {
      expect((error as Error).message).toContain(
        'result.json for update_project_description must include a description object',
      )
    }
    const valid = validateWorkerResult(
      historyRequest(),
      {
        summary: 'Structured notes',
        description: {
          content: { summary: 'Structured summary', sourceNotes: ['plain notes'] },
          markdown: '# Project\n\nStructured summary',
        },
      },
      historyContext(),
    )
    expect(valid.description).toEqual({
      content: { summary: 'Structured summary', sourceNotes: ['plain notes'] },
      markdown: '# Project\n\nStructured summary',
    })
  })
})

describe('Phase 13 schema v8 migration and fresh/seed behavior', () => {
  function createHistoryDb(dbPath: string, options: { version: 6 | 7 }): {
    artifactDir: string
    requestId: string
  } {
    const artifactDir = path.join(path.dirname(dbPath), 'artifacts')
    const db = openDb(dbPath)
    const project = createProject(db, {
      id: 'prj_hist',
      name: 'Historical Project',
      descriptionMd: '# Historical',
      descriptionContent: { summary: 'historical' },
      descriptionUpdatedAt: '2026-01-01T00:00:00.000Z',
      config: {},
    })
    const requestId = 'req_hist_description_update'
    const rawInput = 'Historical raw notes about refunds'
    const request = createRequest(db, {
      id: requestId,
      projectId: project.id,
      kind: 'update_project_description',
      mode: null,
      status: 'approved',
      input: { raw_input: rawInput },
      result: {
        summary: 'Historical description update approved',
        applied: { descriptionUpdated: true, appliedAt: '2026-01-02T00:00:00.000Z' },
      },
      review: {
        verdict: 'approved',
        summary: 'Historical review preserved',
        findings: [],
      },
      attempt: 1,
      maxAttempts: 1,
      branch: 'ai/req_hist_description_update',
      deliveryMode: 'local',
      deliveryStatus: 'not_applicable',
      deliveryTargetBranch: 'main',
      idempotencyKey: 'historical-idempotency-key',
      idempotencyTool: 'update_project_description',
      idempotencyHash: fingerprintRequestArguments({ raw_input: rawInput }),
      createdAt: '2026-01-02T00:00:00.000Z',
      startedAt: '2026-01-02T00:00:01.000Z',
      reviewStartedAt: '2026-01-02T00:00:02.000Z',
      finishedAt: '2026-01-02T00:00:03.000Z',
    })
    addEvent(db, request.id, 'request_created', 'Created via MCP tool (update_project_description)')
    addReview(db, request.id, 1, {
      verdict: 'approved',
      summary: 'Historical review preserved',
      findings: [],
    })
    persistArtifacts(
      db,
      request.id,
      project.id,
      [
        {
          kind: 'result',
          title: 'Historical result',
          path: 'historical-result.json',
          content: JSON.stringify({ summary: 'Historical description update approved' }),
        },
      ],
      artifactDir,
    )
    // Rewind the request kind/idempotency metadata to the legacy pre-v8 values.
    db.prepare(
      `UPDATE requests
       SET kind = ?, idempotency_tool = ?
       WHERE id = ?`,
    ).run('save_project_description', 'save_project_description', request.id)
    db.pragma('user_version = 7')
    if (options.version === 6) {
      db.exec('DROP TABLE settings')
      db.pragma('user_version = 6')
    }
    db.close()
    return { artifactDir, requestId }
  }

  for (const version of [7, 6] as const) {
    it(`migrates schema v${version} -> v8 rewriting historical request kind/idempotency metadata and preserving all data`, () => {
      const dir = tempDir()
      const dbPath = path.join(dir, `v${version}.sqlite`)
      const { artifactDir, requestId } = createHistoryDb(dbPath, { version })
      const backupDir = path.join(dir, 'backups')
      const events: SchemaMigrationEvent[] = []
      const migrated = openDb(dbPath, {
        backupDir,
        now: () => new Date('2026-06-01T12:00:00.000Z'),
        onMigrationEvent: (event) => events.push(event),
      })
      expect(getSchemaVersion(migrated)).toBe(8)
      expect(CURRENT_SCHEMA_VERSION).toBe(8)
      expect(SCHEMA_VERSION_HISTORY.some((entry) => entry.version === 8)).toBe(true)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        event: 'schema_migrated',
        fromVersion: version,
        toVersion: 8,
      })
      expect(events[0].steps).toContain('project_description_update_rename')
      if (version === 6) expect(events[0].steps).toContain('settings_key_value')
      expect(path.basename(events[0].backupPath)).toMatch(
        new RegExp(`^pre-migration-v${version}-to-v8-`),
      )
      expect(fs.existsSync(events[0].backupPath)).toBe(true)

      // Pre-migration snapshot is a valid old-version DB retaining the old kind/data.
      const snapshot = new Database(events[0].backupPath, { readonly: true })
      expect(snapshot.pragma('integrity_check', { simple: true })).toBe('ok')
      expect(snapshot.pragma('user_version', { simple: true })).toBe(version)
      expect(
        snapshot.prepare('SELECT kind, idempotency_tool FROM requests WHERE id = ?').get(requestId),
      ).toEqual({
        kind: 'save_project_description',
        idempotency_tool: 'save_project_description',
      })
      if (version === 6) {
        expect(
          snapshot
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'settings'")
            .get(),
        ).toBeUndefined()
      }
      snapshot.close()

      const migratedRequest = getRequest(migrated, requestId)!
      expect(migratedRequest.kind).toBe('update_project_description')
      expect(migratedRequest.projectId).toBe('prj_hist')
      expect(migratedRequest.status).toBe('approved')
      expect(migratedRequest.input).toEqual({ raw_input: 'Historical raw notes about refunds' })
      expect(migratedRequest.result).toEqual({
        summary: 'Historical description update approved',
        applied: { descriptionUpdated: true, appliedAt: '2026-01-02T00:00:00.000Z' },
      })
      expect(migratedRequest.review).toEqual({
        verdict: 'approved',
        summary: 'Historical review preserved',
        findings: [],
      })
      expect(migratedRequest.idempotencyKey).toBe('historical-idempotency-key')
      expect(migratedRequest.idempotencyTool).toBe('update_project_description')
      expect(migratedRequest.idempotencyHash).toBe(
        fingerprintRequestArguments({ raw_input: 'Historical raw notes about refunds' }),
      )
      expect(migratedRequest.branch).toBe('ai/req_hist_description_update')
      expect(migratedRequest.deliveryStatus).toBe('not_applicable')

      const reviews = getReviews(migrated, requestId)
      expect(reviews).toHaveLength(1)
      expect(reviews[0]).toMatchObject({ verdict: 'approved', summary: 'Historical review preserved' })
      const artifacts = getArtifacts(migrated, { requestId })
      expect(artifacts).toHaveLength(1)
      expect(artifacts[0]).toMatchObject({ kind: 'result', title: 'Historical result' })
      expect(fs.existsSync(path.join(artifactDir, requestId, 'historical-result.json'))).toBe(true)
      expect(getEvents(migrated, requestId).map((event) => event.type)).toContain('request_created')

      const project = getProject(migrated, 'prj_hist')!
      expect(project.name).toBe('Historical Project')
      expect(project.descriptionMd).toBe('# Historical')
      expect(project.descriptionContent).toEqual({ summary: 'historical' })

      // Idempotency replay/conflict keeps working for the renamed tool after migration.
      const hash = fingerprintRequestArguments({ raw_input: 'Historical raw notes about refunds' })
      const replay = createRequestIdempotent(
        migrated,
        {
          projectId: 'prj_hist',
          kind: 'update_project_description',
          input: { raw_input: 'Historical raw notes about refunds' },
        },
        { key: 'historical-idempotency-key', tool: 'update_project_description', hash },
      )
      expect(replay.replayed).toBe(true)
      expect(replay.request.id).toBe(requestId)
      expect(() =>
        createRequestIdempotent(
          migrated,
          {
            projectId: 'prj_hist',
            kind: 'update_project_description',
            input: { raw_input: 'Different notes' },
          },
          {
            key: 'historical-idempotency-key',
            tool: 'update_project_description',
            hash: fingerprintRequestArguments({ raw_input: 'Different notes' }),
          },
        ),
      ).toThrowError(/already used for update_project_description/)

      // The unique index still enforces per-project/tool/key uniqueness and allows new keys.
      const fresh = createRequestIdempotent(
        migrated,
        {
          projectId: 'prj_hist',
          kind: 'update_project_description',
          input: { raw_input: 'New notes' },
          createdAt: '2026-06-02T00:00:00.000Z',
        },
        {
          key: 'new-key-after-migration',
          tool: 'update_project_description',
          hash: fingerprintRequestArguments({ raw_input: 'New notes' }),
        },
      )
      expect(fresh.replayed).toBe(false)
      expect(fresh.request.kind).toBe('update_project_description')
      const indexes = migrated.prepare("PRAGMA index_list('requests')").all() as Array<{
        name: string
        unique: number
        partial: number
      }>
      const index = indexes.find((entry) => entry.name === 'idx_requests_idempotency')
      expect(index).toMatchObject({ unique: 1, partial: 1 })
      migrated.close()

      // Snapshot/version transition remains repeatable and idempotent on reopen.
      const reopened = openDb(dbPath, { backupDir })
      expect(getSchemaVersion(reopened)).toBe(8)
      expect(getRequest(reopened, requestId)!.kind).toBe('update_project_description')
      expect(fs.readdirSync(backupDir).filter((name) => name.endsWith('.sqlite'))).toHaveLength(1)
      reopened.close()
    })
  }

  it('handles an existing new-tool idempotency row with the same key without failing migration', () => {
    const dir = tempDir()
    const dbPath = path.join(dir, 'collision.sqlite')
    const db = openDb(dbPath)
    const project = createProject(db, { id: 'prj_collision', name: 'Collision', config: {} })
    const hash = fingerprintRequestArguments({ raw_input: 'same key notes' })
    createRequest(db, {
      id: 'req_old_collision',
      projectId: project.id,
      kind: 'save_project_description',
      input: { raw_input: 'same key notes' },
      result: { summary: 'old data preserved' },
      maxAttempts: 1,
      idempotencyKey: 'shared-migration-key',
      idempotencyTool: 'save_project_description',
      idempotencyHash: hash,
    })
    createRequest(db, {
      id: 'req_new_collision',
      projectId: project.id,
      kind: 'update_project_description',
      input: { raw_input: 'newer same key notes' },
      result: { summary: 'new data preserved' },
      maxAttempts: 1,
      idempotencyKey: 'shared-migration-key',
      idempotencyTool: 'update_project_description',
      idempotencyHash: hash,
    })
    db.pragma('user_version = 7')
    db.close()

    const migrated = openDb(dbPath, { backupDir: path.join(dir, 'backups') })
    expect(getSchemaVersion(migrated)).toBe(8)
    const oldRow = getRequest(migrated, 'req_old_collision')!
    expect(oldRow.kind).toBe('update_project_description')
    expect(oldRow.result).toEqual({ summary: 'old data preserved' })
    expect(oldRow.idempotencyKey).toBeNull()
    expect(oldRow.idempotencyTool).toBeNull()
    expect(oldRow.idempotencyHash).toBeNull()
    const newRow = getRequest(migrated, 'req_new_collision')!
    expect(newRow.idempotencyKey).toBe('shared-migration-key')
    expect(newRow.idempotencyTool).toBe('update_project_description')
    expect(newRow.result).toEqual({ summary: 'new data preserved' })
    migrated.close()
  })

  it('uses current schema/request kinds on fresh databases and demo seed data', async () => {
    const { runtime } = await createTestRuntime({ workerEnabled: false })
    expect(CURRENT_SCHEMA_VERSION).toBe(8)
    expect(getSchemaVersion(runtime.db)).toBe(8)
    expect(REQUEST_KINDS).toEqual([
      'plan_scenario',
      'create_test',
      'fix_tests',
      'update_project_description',
    ])
    const requests = listRequests(runtime.db)
    expect(requests.length).toBeGreaterThan(0)
    for (const request of requests) {
      expect((REQUEST_KINDS as readonly string[]).includes(request.kind)).toBe(true)
      expect(request.kind).not.toBe('save_project_description')
    }
    expect(getArtifacts(runtime.db).length).toBeGreaterThanOrEqual(0)
  })
})

describe('Phase 13 static usage guidance, docs and UI consistency', () => {
  it('updates how_to_use_this_app with important-discoveries guidance while staying static and side-effect free', async () => {
    const { runtime, config } = await createTestRuntime({ workerEnabled: false })
    const base = await startServer(runtime)
    const { call } = await connectMcp(base)

    const count = (table: string) =>
      (runtime.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count
    const requestsBefore = count('requests')
    const eventsBefore = count('request_events')

    const first = await call('how_to_use_this_app', {})
    const second = await call('how_to_use_this_app', {})
    expect(first.instructions).toBe(HOW_TO_USE_AINELLA)
    expect(second.instructions).toBe(first.instructions)

    const guide = first.instructions as string
    for (const fragment of [
      'professional QA agent',
      'Act like a manager',
      'Do NOT prescribe technical implementation details',
      'Test Assets',
      'plan_scenario',
      'create_test',
      'get_project_description',
      'update_project_description',
      'important business rules',
      'terminology',
      'constraints',
      'acceptance criteria',
      'domain knowledge',
      'conventions',
      'discovered behavior',
      'main project description',
      'planning, testing or review',
      'plain language as a manager',
      'Do NOT include selectors, routes, test code, technical implementation details',
      'never include credentials, passwords, tokens or secrets',
      'latest-only',
      'no version history',
      'read the current project description before updating',
    ]) {
      expect(guide, fragment).toContain(fragment)
    }
    expect(guide).not.toContain(config.mcpAuthToken)
    expect(guide).not.toContain(config.uiPassword)
    expect(count('requests')).toBe(requestsBefore)
    expect(count('request_events')).toBe(eventsBefore)
  })

  it('keeps UI types/labels, demo client and README/docs aligned with update_project_description and schema v8', () => {
    expect(kindLabel('update_project_description')).toBe('Update project description')
    expect(kindLabel('save_project_description')).toBe('Update project description')

    const apiSource = fs.readFileSync(path.resolve('web/src/lib/api.ts'), 'utf8')
    expect(apiSource).toContain("| 'update_project_description'")
    expect(apiSource).not.toContain("| 'save_project_description'")
    expect(apiSource).toContain("update_project_description: 'Update project description'")
    expect(apiSource).toContain("if (kind === 'save_project_description') return 'Update project description'")

    const requestsPage = fs.readFileSync(
      path.resolve('web/src/components/requests-page.tsx'),
      'utf8',
    )
    expect(requestsPage).toContain("'update_project_description'")
    expect(requestsPage).not.toContain("'save_project_description'")

    const overviewPage = fs.readFileSync(
      path.resolve('web/src/components/overview-page.tsx'),
      'utf8',
    )
    expect(overviewPage).toContain('Project description')
    expect(overviewPage).toContain('project.descriptionUpdatedAt')

    const demoClient = fs.readFileSync(path.resolve('scripts/demo-client.mjs'), 'utf8')
    expect(demoClient).toContain("call('get_project_description'")
    expect(demoClient).toContain("submitAndWait('update_project_description'")
    expect(demoClient).not.toContain("submitAndWait('save_project_description'")

    const readme = fs.readFileSync(path.resolve('README.md'), 'utf8')
    expect(readme).toContain('docs/INSTALLATION.md')
    expect(readme).toContain('docs/TECH_DETAILS.md')
    expect(readme).toContain('without letting your coding agent bend the tests')
    const techDoc = fs.readFileSync(path.resolve('docs/TECH_DETAILS.md'), 'utf8')
    for (const fragment of [
      '## Project description lifecycle (Phase 13)',
      'get_project_description',
      'update_project_description',
      'Important discoveries',
      'current version 8',
      'project_description_update_rename',
      'Important business rules',
    ]) {
      expect(techDoc).toContain(fragment)
    }
    expect(techDoc).not.toContain('current version 7')

    const deploymentDoc = fs.readFileSync(path.resolve('docs/PRODUCTION_DEPLOYMENT.md'), 'utf8')
    expect(deploymentDoc).toContain('current version: 8')
    expect(deploymentDoc).toContain('project_description_update_rename')
    expect(deploymentDoc).toContain('get_project_description')
    expect(deploymentDoc).toContain('update_project_description')

    const securityDoc = fs.readFileSync(path.resolve('docs/SECURITY_REVIEW.md'), 'utf8')
    expect(securityDoc).toContain('current version 8')
    expect(securityDoc).toContain('Project description lifecycle (Phase 13)')
    expect(securityDoc).toContain('get_project_description')
    expect(securityDoc).toContain('update_project_description')

    const launchDoc = fs.readFileSync(path.resolve('docs/LAUNCH_CHECKLIST.md'), 'utf8')
    expect(launchDoc).toContain('Phase 2–13')
    expect(launchDoc).toContain('Phase 13 project-description lifecycle')
  })
})
