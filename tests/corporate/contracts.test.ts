import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { generateKeyPair, exportJWK, SignJWT } from 'jose'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import type { Binding, Policy, Run, State } from '../../src/corporate'
import { compare } from '../../server/workbench/decisions'
import { migrate } from '../../server/workbench/migrate'
import { makeSeed } from '../../src/domain/seed'
import { createStore } from '../../server/catalog'
import { type Context, digest } from '../../server/workbench/core'
import { command } from '../../server/workbench/commands'
import { server } from '../../server/workbench/api'
import { principal, policy } from '../../server/workbench/auth'
import { tick } from '../../server/workbench/coordinator'
import { staticCard } from '../../server/workbench/artifacts'
import { inspect, payload } from '../../server/workbench/vertex'

const rule: Policy = {
  metric: 'm',
  direction: 'maximize',
  quality: 0,
  margin: 0.1,
  relative: false,
  guardrails: [],
  requireCard: false,
  minRows: 1,
  approverRole: 'approver',
  separateDuties: true,
  approvals: [],
}
const binding: Binding = {
  model: 'risk',
  id: 'risk--qa',
  environment: 'qa',
  profile: 'qa',
  pipeline: 'p',
  dataset: 'd',
  settings: {},
  allowOverrides: [],
  policy: rule,
  revision: 1,
}
async function fixture(t: test.TestContext, withBinding = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wb-contract-')))
  const store = createStore({ kind: 'sqlite', path: join(root, 'test.sqlite') })
  const ctx: Context = {
    root,
    store,
    mode: 'local',
    catalog: { project: 'test', queryProject: 'test', location: 'local', dataset: 'test' },
    healthpipe: resolve('../vertex-ai-pipelines'),
  }
  t.after(async () => {
    await store.close()
    await rm(root, { recursive: true, force: true })
  })
  if (withBinding) await store.transaction((tx) => tx.put('binding', binding.id, binding))
  return ctx
}
function candidate(id: string): Run {
  return {
    id,
    actor: 'user',
    operationId: 'op-' + id,
    createdAt: '2026-01-01T00:00:00.000Z',
    observedAt: '2026-01-01T00:01:00.000Z',
    attempt: 1,
    model: 'risk',
    environment: 'qa',
    request: { model: 'risk', environment: 'qa' },
    execution: 'succeeded',
    ingestion: 'verified',
    evaluation: 'eligible',
    card: 'missing',
    resolved: {
      binding,
      job: 'projects/test/locations/region/pipelineJobs/' + id,
      hash: digest(id),
      labels: { run: id },
      settings: { runner: 'trainer', pipelineRoot: 'gs://bucket/jobs', region: 'region', project: 'test' },
      pipeline: { id: binding.pipeline, adapter: 'healthpipe-v1' },
      template: { trainerTask: 'train' },
      archiveUri: 'gs://bucket/archive/' + id,
    },
    receipt: { runId: id },
    decision: { incumbentRevision: 0, hash: digest('decision' + id), policy: rule, eligible: true },
    approvals: [],
    timeline: [],
  } as unknown as Run
}
test('decimal margins, ties, missing evidence, minimize direction, negative and zero denominators', () => {
  const f = (x: number | null, y: number | null, p = rule, basis = 'b') =>
    compare('champion', p, 'b', x, { id: 'c', date: 'x', metrics: { m: y }, basisId: basis })
  assert.equal(f(0.3, 0.2).outcome, 'improved')
  assert.equal(f(0.29999999999999993, 0.2).outcome, 'improved but below margin')
  assert.equal(f(1, 1).outcome, 'tied')
  assert.equal(f(1, 2).outcome, 'worse')
  assert.equal(f(1, 2, { ...rule, direction: 'minimize' }).improvement, 1)
  assert.equal(f(1, 2, { ...rule, direction: 'minimize' }).rawDelta, -1)
  assert.equal(f(null, 1).candidate, null)
  assert.equal(f(1, null).outcome, 'insufficient evidence')
  assert.equal(f(1, 0, { ...rule, relative: true }).outcome, 'insufficient evidence')
  assert.equal(f(-1, -2).relative, null)
  assert.equal(f(1, 0, rule, 'other').outcome, 'not comparable')
  assert.equal(compare('champion', rule, 'b', 0).outcome, 'no baseline')
})
test('competing champion CAS, key collision, audit authority before projection and stale context', async (t) => {
  const ctx = await fixture(t),
    a = principal(policy(ctx), 'local')
  const candidates = ['a', 'b'].map(candidate)
  await ctx.store.transaction((tx) => candidates.forEach((r) => tx.put('run', r.id, r, binding)))
  const cmd = (r: Run) => ({
    action: 'accept',
    runId: r.id,
    key: r.id,
    hash: r.decision!.hash,
    expectedRevision: 0,
  })
  const race = await Promise.allSettled(candidates.map((r) => command(ctx, a, cmd(r))))
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1)
  const winner = race.find((r) => r.status === 'fulfilled')!.value
  assert.equal(winner.accepted?.revision, 1)
  assert.equal((await ctx.store.history({ kind: 'champion' })).events.length, 0)
  assert.equal((await command(ctx, a, cmd(winner))).accepted?.revision, 1)
  await assert.rejects(command(ctx, a, { ...cmd(winner), expectedRevision: 1 }), /already used/)
  await ctx.store.project()
  assert.equal((await ctx.store.history({ kind: 'champion' })).events.length, 1)
  const challenger = candidate('c')
  challenger.decision!.incumbentRevision = 1
  await ctx.store.transaction((tx) => {
    tx.put('run', 'c', challenger)
    tx.put('binding', binding.id, { ...binding, policy: { ...rule, margin: 0.7 } })
  })
  await assert.rejects(command(ctx, a, { ...cmd(challenger), expectedRevision: 1 }), /Policy changed/)
})
test('gateway JWT verifies issuer, audience, time and scoped grants. Deferred revocation holds historical approval', async (t) => {
  const ctx = await fixture(t)
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const issuer = 'https://synthetic.invalid',
    audience = 'workbench'
  const config = {
    issuer,
    audience,
    jwks: { keys: [await exportJWK(publicKey)] },
    origin: 'https://ui.invalid',
    subjects: { user: ['team'], reviewer: ['review'], outsider: ['else'] },
    grants: [
      { group: 'team', model: 'risk', environment: 'qa', role: 'contributor' },
      { group: 'review', model: 'risk', environment: 'qa', role: 'approver' },
      { group: 'else', model: 'other', environment: 'dev', role: 'viewer' },
    ],
  }
  ctx.authFile = join(ctx.root, 'auth.json')
  const persist = () => writeFile(ctx.authFile!, JSON.stringify(config))
  await persist()
  const sign = (
    sub: string,
    groups: string[],
    aud = audience,
    iss = issuer,
    expires: string | number = '5m',
  ) =>
    new SignJWT({ groups })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuedAt()
      .setExpirationTime(expires)
      .setIssuer(iss)
      .setAudience(aud)
      .setSubject(sub)
      .sign(privateKey)
  const user = await sign('user', ['team']),
    reviewer = await sign('reviewer', ['review']),
    outsider = await sign('outsider', ['else'])
  const api = server(ctx)
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  t.after(() => {
    api.close()
  })
  const addr = api.address()
  assert.ok(addr && typeof addr === 'object')
  const call = (path: string, token: string, body?: object, origin = config.origin) =>
    fetch('http://127.0.0.1:' + addr.port + '/api/wb/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        origin,
        'content-type': 'application/json',
        'x-workbench-assertion': token,
        'x-user': 'user',
      },
      body: body ? JSON.stringify(body) : undefined,
    })
  assert.equal((await call('state', '')).status, 401)
  assert.equal((await call('state', await sign('user', ['team'], 'wrong'))).status, 401)
  assert.equal((await call('state', await sign('user', ['review']))).status, 401)
  assert.equal(
    (await call('state', await sign('user', ['team'], audience, 'https://other.invalid'))).status,
    401,
  )
  assert.equal((await call('state', await sign('user', ['team'], audience, issuer, 1))).status, 401)
  assert.equal((await call('state', user, undefined, 'https://foreign.invalid')).status, 403)
  assert.equal((await call('history?model=risk&environment=qa', outsider)).status, 403)
  const run = candidate('pending')
  run.execution = 'approval pending'
  run.pendingGate = 'training'
  run.ingestion = 'waiting'
  delete run.decision
  delete run.receipt
  const gated = { ...binding, policy: { ...rule, approvals: ['training'] as ['training'] } }
  run.resolved.binding = gated
  await ctx.store.transaction((tx) => {
    tx.put('run', run.id, run, binding)
    tx.put('binding', binding.id, gated)
    tx.put('run', 'private', candidate('private'))
  })
  const unrelated = (await (await call('state', outsider)).json()) as State & { cursor: string }
  assert.equal(unrelated.runs.length, 0)
  const refresh = 'state?since=' + encodeURIComponent(unrelated.cursor)
  assert.equal((await call(refresh, '')).status, 401)
  assert.equal((await (await call(refresh, outsider)).json()).partial, true)
  // A cursor borrowed from another principal cannot retain their view.
  const otherIdentity = await (await call(refresh, user)).json()
  assert.equal(otherIdentity.actor, 'user')
  assert.equal(otherIdentity.partial, undefined)
  assert.deepEqual((await (await call('state?since=' + otherIdentity.cursor, outsider)).json()).runs, [])
  assert.equal((await call('artifact/private/0', outsider)).status, 403)
  assert.equal((await call('exports/private/run', outsider)).status, 403)
  assert.equal(
    (await call('export', outsider, { type: 'run', id: 'private', action: 'download' })).status,
    403,
  )
  const download = await call('exports/private/run', user)
  assert.equal(download.status, 200)
  assert.equal(
    download.headers.get('content-disposition'),
    'attachment; filename="risk-qa-run-private-v1.json"',
  )
  assert.equal((await download.json()).value.id, 'private')
  assert.equal((await call('exports/private/artifacts', user)).status, 409)
  assert.equal((await ctx.store.list('audit')).length, 1)
  const approval = {
    action: 'approve',
    gate: 'training',
    reason: 'Reviewed',
    runId: run.id,
    key: 'approve',
    hash: run.resolved.hash,
  }
  assert.equal((await call('command', user, approval)).status, 403)
  assert.equal((await call('command', reviewer, { ...approval, hash: digest('wrong') })).status, 409)
  assert.equal((await call('command', reviewer, approval)).status, 200)
  const unauthorizedUpdate = await (await call(refresh, outsider)).json()
  assert.equal(unauthorizedUpdate.partial, true)
  assert.deepEqual(unauthorizedUpdate.runs, [])
  assert.equal(unauthorizedUpdate.sync.pending, 0)
  const approved = await (await call('state?since=' + otherIdentity.cursor, user)).json()
  assert.equal(approved.partial, true)
  assert.equal(approved.runs.length, 1)
  assert.equal(approved.runs[0].approvals[0].actor, 'reviewer')
  config.subjects.reviewer = []
  await persist()
  await tick(ctx, run.id)
  const result = await ctx.store.get<Run>('run', run.id)
  assert.equal(result?.execution, 'rejected')
  assert.equal(result?.approvals[0].actor, 'reviewer')
  assert.equal((await ctx.store.list('approval')).length, 1)
  const queued = {
    ...run,
    id: 'queued',
    pendingGate: undefined,
    execution: 'queued',
    resolved: { ...run.resolved, binding },
  }
  await ctx.store.transaction((tx) => {
    tx.put('binding', binding.id, binding)
    tx.put('run', 'queued', queued, binding)
    tx.put(
      'work',
      'queued',
      { id: 'queued', kind: 'train', actor: 'user', due: 0, failures: 0 },
      { project: false },
    )
  })
  config.subjects.user = []
  await persist()
  await tick(ctx, 'queued')
  assert.equal((await ctx.store.get<Run>('run', 'queued'))?.execution, 'rejected')
})
test('immutable Vertex identity, unknown create response, renderer failure and cached task rejection', () => {
  const r = candidate('unique')
  const { body, submission } = payload(r, {
    templateSpec: { graph: 'train' },
    parameters: { run_id: r.id },
    configUri: 'gs://bucket/config#18446744073709551615',
  })
  const job = {
    ...body,
    name: r.resolved.job,
    state: 'PIPELINE_STATE_FAILED',
    jobDetail: {
      taskDetails: [
        {
          taskName: 'train',
          state: 'SUCCEEDED',
          startTime: '1',
          endTime: '2',
          outputs: {
            executed_notebook: {
              artifacts: [{ uri: 'gs://bucket/output', metadata: { canonical_run: r.resolved.archiveUri } }],
            },
          },
        },
        { taskName: 'nbconvert', state: 'FAILED' },
      ],
    },
  }
  assert.equal(inspect(r, submission, job).state, 'succeeded')
  assert.equal(inspect(r, submission, job).renderer, 'FAILED')
  assert.throws(() => inspect(r, submission, { ...job, serviceAccount: 'other' }), /fingerprint/)
  assert.throws(() => inspect(r, submission, { ...job, pipelineSpec: { graph: 'changed' } }), /fingerprint/)
  job.jobDetail.taskDetails[0].state = 'SKIPPED'
  assert.throws(() => inspect(r, submission, { ...job, state: 'PIPELINE_STATE_SUCCEEDED' }), /Cached/)
})
test('static viewer disallows scripts, forms, external images, targets, onload and frame navigation', () => {
  const html = staticCard(
    Buffer.from(
      '<html><script>fetch("/api")</script><iframe src="x"></iframe><img onload="x" src="https://remote/x"><form action="/command"><a href="https://remote" target="_top">Hello</a></form></html>',
    ),
  )
  assert.doesNotMatch(html, /onload|remote|<script|<form|iframe|target=|fetch\(/)
  assert.match(html, /Hello/)
})
test('browser and SQLite migration preserves bytes, stage pins, replay and conflicting champions', async (t) => {
  const ctx = await fixture(t)
  const seed = makeSeed(),
    json = JSON.stringify(seed),
    browser = join(ctx.root, 'browser.json'),
    backups = join(ctx.root, 'backups')
  await writeFile(browser, json)
  const dbPath = join(ctx.root, 'old.sqlite'),
    sql = new DatabaseSync(dbPath)
  sql.exec('CREATE TABLE revisions (version INTEGER PRIMARY KEY, body TEXT)')
  sql.prepare('INSERT INTO revisions VALUES(?,?)').run(1, json)
  sql.close()
  const first = await migrate(ctx.store, browser, backups, 'operator')
  assert.ok(first.imported > 0)
  assert.equal(await readFile(first.backup, 'utf8'), json)
  assert.equal((await migrate(ctx.store, dbPath, backups, 'operator')).imported, 0)
  assert.equal((await migrate(ctx.store, browser, backups, 'operator')).imported, 0)
  assert.ok((await migrate(ctx.store, 'infra/stage-bindings.json', backups, 'operator')).imported > 0)
  const project = seed.projects.find(
    (p) => p.championId && seed.models.some((m) => m.projectId === p.id && m.id !== p.championId),
  )!
  project.championId = seed.models.find((m) => m.projectId === project.id && m.id !== project.championId)!.id
  await writeFile(browser, JSON.stringify(seed))
  assert.deepEqual((await migrate(ctx.store, browser, backups, randomUUID())).conflicts, [project.id])
  assert.equal((await ctx.store.list('champion')).length, 0)
})

test('only registered producers can wake existing work. Terminal and conflicting deliveries cannot change a decision', async (t) => {
  const { notify } = await import('../../server/workbench/events')
  const ctx = await fixture(t),
    a = principal(policy(ctx), 'local'),
    r = candidate('delivery')
  r.observedAt = '2026-12-13T11:00:00.000Z'
  r.execution = 'running'
  const pin = {
    uri: r.resolved.archiveUri + '/card.html',
    sha256: digest('card'),
    generation: '18446744073709551615',
  }
  r.receipt!.artifacts = [{ ...pin, kind: 'card', size: 10, path: 'card.html', contentType: 'text/html' }]
  await ctx.store.transaction((tx) => {
    tx.put('run', r.id, r, binding)
    tx.put(
      'work',
      r.id,
      { kind: 'train', id: r.id, actor: r.actor, due: Date.now() + 45000, failures: 0 },
      { project: false },
    )
  })
  const header = {
    model: r.model,
    environment: r.environment,
    producer: 'local',
    job: r.resolved.job,
    hash: r.resolved.hash,
    runId: r.id,
    observedAt: r.observedAt,
  }
  const job = { ...header, eventId: 'd1', type: 'job', state: 'succeeded' }
  await assert.rejects(notify(ctx, a, { ...job, producer: 'browser' }), /producer/)
  await assert.rejects(notify(ctx, a, { ...job, job: 'unrelated' }), /identity/)
  assert.equal((await notify(ctx, a, job)).status, 'refresh requested')
  assert.equal((await notify(ctx, a, job)).status, 'duplicate')
  assert.equal((await ctx.store.get<Run>('run', r.id))?.execution, 'running')
  await assert.rejects(notify(ctx, a, { ...job, state: 'failed' }), /quarantined/)
  assert.equal((await ctx.store.pending()).quarantined, 1)
  r.execution = 'succeeded'
  await ctx.store.transaction((tx) => tx.put('run', r.id, r, binding))
  assert.equal(
    (
      await notify(ctx, a, {
        ...job,
        eventId: 'd2',
        state: 'running',
        observedAt: '2026-12-13T10:00:00.000Z',
      })
    ).status,
    'recorded only',
  )
  const object = { ...header, eventId: 'd3', type: 'object', ...pin }
  await assert.rejects(notify(ctx, a, { ...object, generation: '2' }), /generation/)
  assert.equal((await notify(ctx, a, object)).status, 'recorded only')
  assert.equal((await ctx.store.get<Run>('run', r.id))?.execution, 'succeeded')
})

test('cancelling a paused submission wakes its observer and confirms the same job without fitting', async (t) => {
  const ctx = await fixture(t)
  const actor = principal(policy(ctx), 'local')
  const r = candidate('paused')
  r.actor = actor.id
  r.execution = 'running'
  r.resolved.settings.pipelineRoot = join(ctx.root, 'jobs')
  const reservation = 'jobs-' + r.resolved.settings.project + '-' + r.resolved.settings.region
  await ctx.store.transaction((tx) => {
    tx.put('run', r.id, r, binding)
    tx.put('work', r.id, { id: r.id, kind: 'train', actor: r.actor, done: true, failures: 4 }, { project: false })
    tx.put('quota', reservation, [{ id: r.id, limit: 1 }], { project: false })
  })
  assert.deepEqual(await ctx.store.due(Date.now()), [])
  const cmd = { action: 'cancel', key: 'cancel-paused', runId: r.id }
  assert.equal((await command(ctx, actor, cmd)).execution, 'cancel requested')
  assert.deepEqual(await ctx.store.due(Date.now()), [r.id])
  await tick(ctx, r.id)
  const replay = await command(ctx, actor, cmd)
  assert.equal(replay.execution, 'cancelled')
  assert.equal(replay.resolved.job, r.resolved.job)
  assert.equal(replay.operationId, r.operationId)
  assert.deepEqual(await ctx.store.due(Date.now()), [])
  assert.deepEqual(await ctx.store.get('quota', reservation), [])
})

test('crash after Vertex acceptance reconciles the existing job and a cancellation race honors the eventual result', async (t) => {
  const { reconcileVertex } = await import('../../server/workbench/vertex')
  const ctx = await fixture(t),
    r = candidate('fit-once')
  r.execution = 'running'
  await ctx.store.transaction((tx) => tx.put('run', r.id, r, binding))
  let staged = 0,
    created = 0,
    cancels = 0
  let job: Record<string, unknown> | undefined
  const transport = {
    async stage() {
      staged++
      return {
        templateSpec: { graph: 'train' },
        parameters: { run_id: r.id, config_uri: 'gs://bucket/config#18446744073709551615' },
        configUri: 'gs://bucket/config#18446744073709551615',
      }
    },
    async request(url: string, body?: object) {
      if (url.endsWith(':cancel')) {
        cancels++
        return new Response(null, { status: 409 })
      }
      if (body) {
        created++
        assert.match(url, /pipelineJobs\?pipelineJobId=fit-once$/)
        assert.ok(await ctx.store.get('quota', 'submitted-' + r.id))
        job = { ...body, name: r.resolved.job, state: 'PIPELINE_STATE_RUNNING' }
        throw Error('Lost response after accepted create')
      }
      assert.ok(url.endsWith(r.resolved.job))
      return job ? Response.json(job) : new Response(null, { status: 404 })
    },
  }
  await assert.rejects(reconcileVertex(ctx, r, true, transport), /Lost response/)
  assert.equal((await reconcileVertex(ctx, r, true, transport)).state, 'running')
  r.execution = 'cancel requested'
  assert.equal((await reconcileVertex(ctx, r, false, transport)).state, 'running')
  job = {
    ...job,
    state: 'PIPELINE_STATE_SUCCEEDED',
    jobDetail: {
      taskDetails: [
        {
          taskName: 'train',
          state: 'SUCCEEDED',
          startTime: '1',
          endTime: '2',
          outputs: {
            executed_notebook: {
              artifacts: [{ uri: 'gs://bucket/output', metadata: { canonical_run: r.resolved.archiveUri } }],
            },
          },
        },
      ],
    },
  }
  assert.equal((await reconcileVertex(ctx, r, false, transport)).state, 'succeeded')
  assert.deepEqual([staged, created, cancels], [1, 1, 1])
})

test('legacy generation pins, evaluation and handoff versions remain non-promotable and replayable', async (t) => {
  const ctx = await fixture(t),
    folder = join(ctx.root, 'backups')
  const source = join(ctx.root, 'legacy.json')
  const receipt = {
    schema_version: '3.0',
    project_id: 'risk',
    model_version_id: 'candidate-1',
    champion_revision: 3,
    selection: {
      decision_id: 'winner',
      selected_at: '2024-01-02T00:00:00Z',
      score: 0.8123456789012345,
      previous_champion_score: null,
    },
    training_data: { snapshot_manifest_generation: '18446744073709551615' },
    evaluation: { version_id: 'eval' },
    provenance: { binding_revision: 'original', training_recipe: { revision: 'v1' } },
  }
  await writeFile(source, JSON.stringify(receipt))
  assert.equal((await migrate(ctx.store, source, folder, 'actor')).imported, 1)
  const record = (
    await ctx.store.list<{
      eligible: boolean
      record: { score: number; revision: number; training: unknown }
    }>('migration')
  )[0]
  assert.equal(record.eligible, false)
  assert.equal(record.record.revision, 3)
  assert.equal(record.record.score, receipt.selection.score)
  assert.deepEqual(record.record.training, receipt.training_data)
  const original = 'public/datasets/dev/patient-observations.json'
  assert.equal((await migrate(ctx.store, original, folder, 'actor')).imported, 1)
  assert.equal((await migrate(ctx.store, original, folder, 'actor')).imported, 0)
  assert.equal((await ctx.store.list('champion')).length, 0)
})
test('report repair failure keeps the verified model, decision, and evaluation unchanged', async (t) => {
  const ctx = await fixture(t),
    a = principal(policy(ctx), 'local')
  const r = candidate('historical')
  r.actor = a.id
  r.resolved.settings.retries = 0
  r.receipt!.artifacts = [
    {
      kind: 'notebook',
      path: 'executed.ipynb',
      uri: 'missing',
      size: 1,
      sha256: digest('missing'),
      generation: '1',
      contentType: 'application/json',
    },
  ]
  await ctx.store.transaction((tx) => tx.put('run', r.id, r, binding))
  await command(ctx, a, { key: 'render', runId: r.id, action: 'repair' })
  await tick(ctx, r.id)
  const observed = await ctx.store.get<Run>('run', r.id)
  assert.equal(observed?.repairStatus, 'failed')
  assert.deepEqual(observed?.decision, r.decision)
  assert.equal(observed?.evaluation, 'eligible')
  assert.equal(observed?.execution, 'succeeded')
  assert.equal(observed?.error, undefined)
  assert.ok(observed?.repairError)
})

test('published JSON Schemas validate exact issued evidence, nullable comparisons and Unicode configuration imports', async (t) => {
  const { default: Ajv } = await import('ajv/dist/2020.js')
  const { default: formats } = await import('ajv-formats')
  const { reviewConfig, configSchema } = await import('../../server/workbench/config')
  const { evidence } = await import('../../src/wbExport')
  const ajv = new Ajv({ strict: false })
  formats(ajv)
  async function validate(name: string, value: unknown) {
    const schema = JSON.parse(
      await readFile('public/contracts/workbench/' + name + '-v1.schema.json', 'utf8'),
    )
    const check = ajv.compile(schema)
    assert.ok(check(value), ajv.errorsText(check.errors))
  }
  const issued = JSON.parse(await readFile('docs/workbench/evidence/handoff.json', 'utf8'))
  await validate('handoff', issued)
  const comparison = JSON.parse(await readFile('docs/workbench/evidence/comparison.json', 'utf8'))
  await validate('decision', comparison.value)
  assert.equal(comparison.value.comparisons[0].baseline, null)
  const ctx = await fixture(t, false),
    user = principal(policy(ctx), 'local')
  const record = {
    id: 'regression',
    name: '測定 Δ · mañana',
    revision: 0,
    task: 'regression',
    target: 'duration',
    owner: 'Team',
    purpose: 'Estimate duration',
  }
  const config = { models: [record] }
  const doc = evidence('configuration', record.id, config)
  await validate('export', doc)
  await validate('configuration', doc.value)
  const decoded = configSchema.parse(JSON.parse(JSON.stringify(doc)).value)
  assert.equal(decoded.models?.[0].name, record.name)
  const preview = await reviewConfig(ctx, user, decoded)
  assert.deepEqual(preview.unresolved, [])
  await reviewConfig(ctx, user, decoded, preview.hash)
  assert.deepEqual(await ctx.store.get('model', record.id), { ...record, revision: 1 })
  assert.deepEqual((await reviewConfig(ctx, user, decoded)).changes, [])
  // Historical run evidence cannot masquerade as configuration.
  await assert.rejects(reviewConfig(ctx, user, issued))
  const pin = { ...issued.receipt.card, generation: '18446744073709551615' }
  await validate('artifact', pin)
  assert.equal(JSON.parse(JSON.stringify(pin)).generation, '18446744073709551615')
  const { digest: checksum, ...body } = issued
  assert.equal(checksum, digest(body))
})

test('shared project and region enforce one aggregate slot through a restart, independent regions can proceed', async (t) => {
  const { mkdir } = await import('node:fs/promises')
  const ctx = await fixture(t, false)
  const root = join(ctx.root, 'jobs')
  const queue = async (id: string, model: string, region: string) => {
    const r = candidate(id)
    const b = { ...binding, id: model + '--qa', model }
    r.actor = 'local'
    r.execution = 'queued'
    r.model = model
    r.request.model = model
    r.resolved.binding = b
    Object.assign(r.resolved.settings, { region, pipelineRoot: root, concurrency: 1, timeoutSeconds: 120 })
    const folder = join(root, model, 'qa', id)
    await mkdir(folder, { recursive: true })
    await writeFile(
      join(folder, 'claim.json'),
      JSON.stringify({ hash: r.resolved.hash, started: Date.now() / 1000 }),
    )
    await ctx.store.transaction((tx) => {
      tx.put('binding', b.id, b, b)
      tx.put('run', id, r, b)
      tx.put('work', id, { id, actor: 'local', kind: 'train', due: 0, failures: 0 }, { project: false })
    })
    return { r, folder }
  }
  const first = await queue('first', 'alpha', 'west')
  const second = await queue('second', 'bravo', 'west')
  const third = await queue('third', 'charlie', 'east')
  await tick(ctx, first.r.id)
  const otherStore = createStore({ kind: 'sqlite', path: join(ctx.root, 'test.sqlite') })
  t.after(() => otherStore.close())
  const restarted = { ...ctx, store: otherStore }
  await Promise.all([tick(restarted, second.r.id), tick(ctx, third.r.id)])
  assert.equal((await ctx.store.get<Run>('run', 'second'))?.execution, 'queued')
  assert.equal((await ctx.store.get<Run>('run', 'third'))?.execution, 'running')
  const user = principal(policy(ctx), 'local')
  const refresh = (r: Run) => command(ctx, user, { runId: r.id, key: randomUUID(), action: 'refresh' })
  await writeFile(
    join(first.folder, 'result.json'),
    JSON.stringify({ hash: first.r.resolved.hash, state: 'cancelled', receipt: { ok: false } }),
  )
  await refresh(first.r)
  await tick(restarted, 'first')
  await refresh(second.r)
  await tick(restarted, 'second')
  assert.equal((await ctx.store.get<Run>('run', 'first'))?.execution, 'cancelled')
  assert.equal((await ctx.store.get<Run>('run', 'second'))?.execution, 'running')
  assert.deepEqual(await ctx.store.get('quota', 'jobs-test-west'), [{ id: 'second', limit: 1 }])
})

test('first champion requires sample support, a verified card, minimum quality and secondary guardrails', async () => {
  const { decide } = await import('../../server/workbench/decisions')
  const run = candidate('quality')
  const b = {
    ...binding,
    policy: {
      ...rule,
      quality: 0.8,
      minRows: 50,
      requireCard: true,
      guardrails: [{ metric: 'cost', direction: 'minimize' as const, quality: 0.2 }],
    },
  }
  Object.assign(run.receipt!, {
    basis: { id: 'cohort', rows: 45 },
    metrics: { m: 0.79, cost: 0.26 },
    internalName: '',
  })
  const evidence = decide(run, b, null)
  assert.equal(evidence.eligible, false)
  assert.equal(evidence.comparisons[0].outcome, 'no baseline')
  assert.equal(evidence.reasons.length, 4)
  run.card = 'verified'
  run.receipt!.basis.rows = 50
  run.receipt!.metrics = { m: 0.8, cost: 0.2 }
  assert.equal(decide(run, b, null).eligible, true)
})

test('reviewer separation and revocation at acceptance preserve the original approval evidence', async (t) => {
  const ctx = await fixture(t)
  const r = candidate('separation')
  const p = { ...rule, approvals: ['acceptance' as const] }
  r.pendingGate = 'acceptance'
  r.decision!.policy = p
  const current = { ...binding, policy: p }
  await ctx.store.transaction((tx) => {
    tx.put('binding', binding.id, current)
    tx.put('run', r.id, r, binding)
  })
  const g = { role: 'administrator' as const, model: 'risk', environment: 'qa' }
  const approve = {
    action: 'approve',
    runId: r.id,
    key: 'review',
    gate: 'acceptance',
    reason: 'Checked evidence',
    hash: r.decision!.hash,
  }
  await assert.rejects(command(ctx, { id: r.actor, roles: [g] }, approve), /requester/)
  // Signed-in reviewer was permitted at approval. The directory no longer
  // contains that identity when another user consumes the approval.
  const reviewed = await command(ctx, { id: 'reviewer', roles: [g] }, approve)
  assert.equal(reviewed.approvals[0].actor, 'reviewer')
  await assert.rejects(
    command(ctx, principal(policy(ctx), 'local'), {
      action: 'accept',
      runId: r.id,
      key: 'accept',
      hash: r.decision!.hash,
      expectedRevision: 0,
    }),
    /Permission denied/,
  )
  assert.equal((await ctx.store.list('approval')).length, 1)
  assert.equal(await ctx.store.get('champion', binding.id), null)
})
