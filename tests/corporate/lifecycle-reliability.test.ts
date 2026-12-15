import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Binding, Champion, Run } from '../../src/corporate'
import { createStore } from '../../server/catalog'
import { policy, principal } from '../../server/workbench/auth'
import { command, verify, verifySource, type Work } from '../../server/workbench/commands'
import { beforeSubmit, tick } from '../../server/workbench/coordinator'
import { digest, now, scope, type Context } from '../../server/workbench/core'
import { compare, decide } from '../../server/workbench/decisions'
import { notify } from '../../server/workbench/events'
import { reconcileVertex } from '../../server/workbench/vertex'

// Use the checked-in synthetic contract as structured evidence only. There is
// no executable runtime, storage client or network transport in these tests.
async function fixture(t: test.TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wb-lifecycle-')))
  const path = join(root, 'isolated.sqlite')
  const ctx: Context = {
    root,
    mode: 'local',
    store: createStore({ kind: 'sqlite', path }),
    healthpipe: join(root, 'no-runtime'),
    catalog: { project: 'test', queryProject: 'test', location: 'local', dataset: 'test' },
  }
  t.after(async () => {
    await ctx.store.close()
    await rm(root, { recursive: true, force: true })
  })
  const example = JSON.parse(
    await readFile(new URL('../../docs/workbench/evidence/handoff.json', import.meta.url), 'utf8'),
  )
  const { model, environment, operationId, runId: id, configuration: resolved, receipt } = example
  const binding: Binding = resolved.binding
  binding.policy = { ...binding.policy, requireCard: false, approvals: [] }
  const at = now()
  const run: Run = {
    id,
    model,
    environment,
    operationId,
    attempt: 1,
    actor: 'local',
    request: { model, environment },
    resolved,
    receipt,
    execution: 'succeeded',
    ingestion: 'verified',
    evaluation: 'waiting',
    card: 'verified',
    timeline: [],
    approvals: [],
    startedAt: at,
    finishedAt: at,
    createdAt: at,
    observedAt: at,
  }
  const s = run.resolved.settings
  Object.assign(s, { pipelineRoot: join(root, 'jobs'), timeoutSeconds: 600, retries: 0, concurrency: 1 })
  run.resolved.archiveUri = join(root, 'archive')
  const dir = join(s.pipelineRoot, model, environment, id)
  const key = 'jobs-' + s.project + '-' + s.region
  const user = principal(policy(ctx), 'local')
  const task: Work = { id, actor: user.id, kind: 'train', due: 0, failures: 0 }
  const persist = (job?: Work) =>
    ctx.store.transaction((tx) => {
      tx.put('binding', binding.id, binding, scope(run))
      tx.put('run', id, run, scope(run))
      if (job) tx.put('work', id, job, { project: false })
      if (run.execution === 'running') tx.put('quota', key, [{ id, limit: 1 }], { project: false })
    })
  const current = async () => (await ctx.store.get<Run>('run', id))!
  const work = async () => (await ctx.store.get<Work>('work', id))!
  const restart = async () => {
    await ctx.store.close()
    ctx.store = createStore({ kind: 'sqlite', path })
  }
  return { ctx, run, id, binding, dir, key, user, task, persist, current, work, restart }
}

test('distinct click keys reserve one launch revision, and an expired work record cannot reopen a terminal run', async (t) => {
  const { ctx, run, id, user, work, dir } = await fixture(t)
  const { model, profile, binding, pipeline, dataset } = run.resolved
  await ctx.store.transaction((tx) => {
    for (const [kind, row] of Object.entries({ model, profile, binding, pipeline, dataset }))
      tx.put(kind, row.id, row)
    tx.put(
      'quota',
      'review-' + id,
      {
        id,
        actor: user.id,
        createdAt: now(),
        operationId: run.operationId,
        attempt: 1,
        request: run.request,
        resolved: run.resolved,
        checks: [],
      },
      { project: false },
    )
  })
  const request = { action: 'launch', key: 'first', runId: id, request: run.request, hash: run.resolved.hash }
  await Promise.all([command(ctx, user, request), command(ctx, user, { ...request, key: 'second' })])
  await ctx.store.project()
  assert.equal((await ctx.store.history({ kind: 'run' })).events.length, 1)
  assert.equal((await ctx.store.history({ kind: 'attempt' })).events.length, 1)
  await assert.rejects(
    command(ctx, user, { ...request, key: 'second', hash: digest('changed') }),
    /already used/,
  )
  assert.equal((await work()).kind, 'train')
  await ctx.store.transaction((tx) => tx.put('run', id, run, scope(run)))
  await tick(ctx, id)
  assert.equal((await work()).done, true)
  assert.equal(existsSync(dir), false)
  assert.equal((await command(ctx, user, request)).execution, 'succeeded')
})

test('a revoked promotion source grant prevents queued execution without consulting source artifacts', async (t) => {
  const { ctx, run, id, task, persist, current, dir } = await fixture(t)
  run.execution = 'queued'
  run.request.sourceRunId = 'source'
  ctx.authFile = join(ctx.root, 'grants.json')
  await writeFile(
    ctx.authFile,
    JSON.stringify({
      issuer: 'synthetic',
      audience: 'test',
      origin: 'https://example.invalid',
      jwks: { keys: [] },
      subjects: { local: [] },
      grants: [{ ...scope(run), role: 'contributor', subject: 'local' }],
    }),
  )
  await persist(task)
  await ctx.store.transaction((tx) =>
    tx.put(
      'run',
      'source',
      {
        ...run,
        id: 'source',
        environment: 'dev',
        execution: 'succeeded',
        accepted: { revision: 1 },
      },
      { model: run.model, environment: 'dev' },
    ),
  )
  await tick(ctx, id)
  assert.equal((await current()).execution, 'rejected')
  assert.match((await current()).error!, /Permission denied/)
  assert.equal(existsSync(dir), false)
})

test('a newer source champion leaves the accepted pin intact, but closing the promotion route blocks execution', async (t) => {
  const { ctx, run, user } = await fixture(t)
  const pin = run.resolved.sourceLineage!.at(-1)!
  run.request.sourceRunId = pin.runId
  const source = {
    ...run,
    id: pin.runId,
    environment: pin.environment,
    operationId: pin.operationId,
    resolved: { ...run.resolved, hash: pin.configurationHash },
    accepted: { revision: pin.championRevision },
    decision: { hash: pin.decisionHash, policy: { requireCard: true } },
    receipt: { selectedModel: { id: pin.modelVersion } },
  }
  await ctx.store.transaction((tx) => {
    tx.put('run', pin.runId, source, { model: run.model, environment: pin.environment })
    tx.put('profile', pin.environment, { destinations: [run.environment] })
    tx.put('champion', run.model + '--' + pin.environment, {
      runId: 'newer',
      revision: pin.championRevision + 1,
    })
  })
  const check = () => ctx.store.transaction((tx) => verifySource(tx, run, user))
  await check()
  await ctx.store.transaction((tx) => tx.put('profile', pin.environment, { destinations: [] }))
  await assert.rejects(check(), /Promotion path/)
})

test('revocation after reservation safely fences local creation and releases the shared slot', async (t) => {
  const { ctx, run, id, task, persist, current, dir, key, restart } = await fixture(t)
  run.actor = 'former'
  run.execution = 'running'
  await persist({ ...task, actor: 'former' })
  await tick(ctx, id)
  assert.equal((await current()).jobState, 'not submitted')
  assert.equal((await current()).execution, 'failed')
  assert.deepEqual(await ctx.store.get('quota', key), [])
  assert.equal(JSON.parse(await readFile(join(dir, 'cancelled.json'), 'utf8')).hash, run.resolved.hash)
  assert.equal(existsSync(join(dir, 'claim.json')), false)
  // Model an interruption after the exclusive marker, before storing the result.
  run.actor = 'local'
  await persist(task)
  await restart()
  await tick(ctx, id)
  assert.equal((await current()).jobState, 'not submitted')
  assert.equal(existsSync(join(dir, 'claim.json')), false)
  assert.deepEqual(await ctx.store.get('quota', key), [])
})

test('a transient binding read failure never commits a permanent rejection', async (t) => {
  const { ctx, run, id, task, persist, current, work } = await fixture(t)
  run.execution = 'queued'
  await persist(task)
  const broken: Context = {
    ...ctx,
    store: {
      ...ctx.store,
      transaction: (fn) =>
        ctx.store.transaction((tx) =>
          fn({
            ...tx,
            async get<T>(kind: string, key: string) {
              if (kind === 'binding') throw Error('transient database read')
              return tx.get<T>(kind, key)
            },
          }),
        ),
    },
  }
  await assert.rejects(tick(broken, id), /transient database read/)
  assert.equal((await current()).execution, 'queued')
  assert.deepEqual(await work(), task)
})

test('cancellation checks the actual requester again and preserves a concurrently completed job', async (t) => {
  const { ctx, run, id, task, persist, current, dir, user, key } = await fixture(t)
  run.execution = 'running'
  await persist(task)
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'claim.json'),
    JSON.stringify({ hash: run.resolved.hash, started: Date.now() / 1000 }),
  )
  const cancel = { action: 'cancel', key: 'revoke', runId: id }
  await command(ctx, { ...user, id: 'former' }, cancel)
  await tick(ctx, id)
  assert.equal((await current()).execution, 'running')
  assert.match((await current()).error!, /Cancellation denied/)
  assert.equal(existsSync(join(dir, 'cancel')), false)
  await command(ctx, user, { ...cancel, key: 'authorized' })
  await writeFile(
    join(dir, 'result.json'),
    JSON.stringify({ hash: run.resolved.hash, state: 'succeeded', receipt: { ok: false } }),
  )
  await tick(ctx, id)
  assert.equal((await current()).execution, 'succeeded')
  assert.equal((await current()).ingestion, 'pending')
  assert.deepEqual(await ctx.store.get('quota', key), [])
})

test('a paused observer retains its deadline through restart and never recreates a missing observed job', async (t) => {
  const { ctx, run, id, task, persist, current, work, dir, user, key, restart } = await fixture(t)
  run.execution = 'running'
  run.jobState = 'running'
  await persist(task)
  await tick(ctx, id)
  const paused = await work()
  assert.equal(paused.paused, true)
  assert.equal(paused.due, Date.parse(run.startedAt!) + 600_000)
  assert.equal(existsSync(dir), false)
  assert.deepEqual(await ctx.store.get('quota', key), [{ id, limit: 1 }])
  await restart()
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'claim.json'),
    JSON.stringify({ hash: run.resolved.hash, started: Date.now() / 1000 }),
  )
  const earlier = new Date(Date.now() - 601_000).toISOString()
  await ctx.store.transaction((tx) => {
    tx.put('run', id, { ...run, startedAt: earlier }, scope(run))
    tx.put('work', id, { ...paused, due: 0 }, { project: false })
  })
  await tick(ctx, id)
  assert.equal((await current()).execution, 'cancel requested')
  assert.equal(existsSync(join(dir, 'cancel')), true)
  await writeFile(
    join(dir, 'result.json'),
    JSON.stringify({ hash: run.resolved.hash, state: 'cancelled', receipt: { ok: false } }),
  )
  await command(ctx, user, { action: 'refresh', key: 'resume', runId: id })
  await tick(ctx, id)
  assert.equal((await current()).execution, 'cancelled')
  assert.deepEqual(await ctx.store.get('quota', key), [])
})

test('a stale lease, changed configuration or changed policy during staging cannot submit a Vertex job', async (t) => {
  const { ctx, run, id, task, binding, persist } = await fixture(t)
  run.execution = 'running'
  task.lease = 'original'
  task.until = Date.now() + 120_000
  let creates = 0
  for (const change of ['lease', 'configuration', 'policy']) {
    await persist(task)
    const submit = reconcileVertex(
      ctx,
      run,
      true,
      {
        request: async (_url, body) => {
          if (body) creates++
          return new Response(null, { status: 404 })
        },
        stage: async () => {
          await ctx.store.transaction((tx) => {
            if (change === 'lease') tx.put('work', id, { ...task, lease: 'other' }, { project: false })
            else if (change === 'configuration')
              tx.put(
                'run',
                id,
                {
                  ...run,
                  resolved: { ...run.resolved, settings: { ...run.resolved.settings, budget: 100 } },
                },
                scope(run),
              )
            else
              tx.put(
                'binding',
                binding.id,
                { ...binding, policy: { ...binding.policy, quality: 0.99 } },
                scope(run),
              )
          })
          return { templateSpec: {}, parameters: { run_id: id }, configUri: 'gs://example/config#1' }
        },
      },
      (tx, live) => beforeSubmit(ctx, tx, { w: task, r: run }, live),
    )
    await assert.rejects(
      submit,
      change === 'lease'
        ? /lease/
        : change === 'configuration'
          ? /changed during staging/
          : /policy has changed/,
    )
    assert.equal(await ctx.store.get('quota', 'submitted-' + id), null)
  }
  assert.equal(creates, 0)
})

test('approvals reject blank reasons and cannot authorize changed evidence under an old decision', async (t) => {
  const { ctx, run, id, persist, user, binding, current } = await fixture(t)
  binding.policy.approvals = ['acceptance']
  run.decision = decide(run, binding, null)
  run.evaluation = 'eligible'
  run.pendingGate = 'acceptance'
  await persist()
  const approve = { action: 'approve', key: 'review', runId: id, gate: 'acceptance', hash: run.decision.hash }
  await assert.rejects(command(ctx, user, { ...approve, reason: '  ' }), /reason/)
  const approved = await command(ctx, user, { ...approve, reason: 'Checked the evidence' })
  approved.receipt!.basis.id = digest('different assignment')
  await ctx.store.transaction((tx) => tx.put('run', id, approved, scope(run)))
  await assert.rejects(
    command(ctx, user, {
      action: 'accept',
      runId: id,
      key: 'accept',
      hash: run.decision.hash,
      expectedRevision: 0,
    }),
    /evidence changed/,
  )
  assert.equal((await current()).approvals.length, 1)
  assert.equal(await ctx.store.get('champion', binding.id), null)
})

test('authorized recovery after owner departure and handoff verification use the precise champion revision', async (t) => {
  const { ctx, run, id, persist, user, binding, current } = await fixture(t)
  run.actor = 'former'
  await persist()
  await command(ctx, user, { action: 'reconcile', key: 'recover', runId: id })
  await tick(ctx, id)
  const reviewed = await current()
  assert.equal(reviewed.evaluation, 'eligible')
  const hash = reviewed.decision!.hash
  const accepted = await command(ctx, user, {
    action: 'accept',
    runId: id,
    key: 'accept',
    hash,
    expectedRevision: 0,
  })
  const issued = await command(ctx, user, { action: 'handoff', runId: id, key: 'issue', hash })
  assert.deepEqual(await verify(ctx, user, issued.handoff!), { valid: true, current: true })
  const newer: Champion = { ...accepted.accepted!, revision: 2 }
  await ctx.store.transaction((tx) => tx.put('champion', binding.id, newer, scope(run)))
  assert.deepEqual(await verify(ctx, user, issued.handoff!), { valid: true, current: false })
  assert.deepEqual(await verify(ctx, user, { ...issued.handoff, champion: newer }), {
    valid: false,
    current: false,
  })
})

test('a conflicting producer event across scopes is quarantined without waking either job', async (t) => {
  const { ctx, run, id, persist, user } = await fixture(t)
  await persist()
  const other = { ...run, id: 'other', environment: 'dev' }
  await ctx.store.transaction((tx) => tx.put('run', other.id, other, scope(other)))
  const notice = {
    ...scope(run),
    runId: id,
    producer: user.id,
    type: 'job',
    state: 'running',
    eventId: 'delivery',
    hash: run.resolved.hash,
    job: run.resolved.job,
    observedAt: now(),
  }
  assert.equal((await notify(ctx, user, notice)).status, 'recorded only')
  await assert.rejects(notify(ctx, user, { ...notice, ...scope(other), runId: other.id }), /quarantined/)
  assert.equal((await ctx.store.pending()).quarantined, 1)
  assert.equal((await notify(ctx, user, notice)).status, 'duplicate')
  assert.deepEqual(await ctx.store.due(Date.now()), [])
})

test('late notices for an older report generation remain deduplicated after repair', async (t) => {
  const { ctx, run, id, persist, user } = await fixture(t)
  const path = 'repairs/old/model_card.html'
  const old = { ...run.receipt!.card!, path, uri: run.resolved.archiveUri + '/' + path }
  run.repair = old
  await persist()
  const notice = {
    ...scope(run),
    runId: id,
    producer: user.id,
    type: 'object',
    eventId: 'repaired',
    uri: old.uri,
    generation: old.generation,
    sha256: old.sha256,
    hash: run.resolved.hash,
    job: run.resolved.job,
    observedAt: now(),
  }
  assert.equal((await notify(ctx, user, notice)).status, 'recorded only')
  run.priorRepairs = [old]
  run.repair = {
    ...old,
    path: 'repairs/new/model_card.html',
    uri: run.resolved.archiveUri + '/repairs/new/model_card.html',
  }
  await persist()
  assert.equal((await notify(ctx, user, notice)).status, 'duplicate')
  await assert.rejects(notify(ctx, user, { ...notice, generation: '2' }), /generation/)
})

test('same-timestamp comparisons use a stable predecessor and cannot point forward', async (t) => {
  const { ctx, run, id, persist, user, current } = await fixture(t)
  await persist()
  await ctx.store.transaction((tx) => {
    for (const key of ['a-earlier', 'z-later'])
      tx.put('run', key, { ...run, id: key, receipt: { ...run.receipt, runId: key } }, scope(run))
  })
  await command(ctx, user, { action: 'reconcile', key: 'recover', runId: id })
  await tick(ctx, id)
  const prior = (await current()).decision!.comparisons.find((row) => row.kind === 'previous')
  assert.equal(prior?.baselineId, 'a-earlier')
})

test('tiny finite baselines cannot be rounded away at the eligibility margin', async (t) => {
  const { binding } = await fixture(t)
  const p = { ...binding.policy, metric: 'm', margin: 1, relative: false }
  const delta = compare('champion', p, 'same', 1, {
    id: 'prior',
    date: now(),
    basisId: 'same',
    metrics: { m: 1e-300 },
  })
  assert.equal(delta.outcome, 'improved but below margin')
})

test('completed training requires matching publication, inventory, generation and inference pins', async (t) => {
  for (const variant of ['original', 'publication', 'location', 'generation', 'runtime']) {
    const { ctx, run, id, persist, task, current, dir, work } = await fixture(t)
    const receipt = run.receipt!
    run.execution = 'running'
    run.ingestion = 'waiting'
    run.resolved.archiveUri = receipt.archiveUri
    delete run.receipt
    if (variant === 'publication')
      (receipt.dataset as { manifestSha256: string }).manifestSha256 = digest('other')
    if (variant === 'location') receipt.artifacts[0].uri += '/other'
    if (variant === 'generation') receipt.artifacts[0].generation = digest('another generation')
    if (variant === 'runtime')
      (receipt.runtime as { manifest: { sha256: string } }).manifest.sha256 = digest('other model')
    await persist(task)
    await mkdir(dir, { recursive: true })
    const hash = run.resolved.hash
    await writeFile(join(dir, 'claim.json'), JSON.stringify({ hash, started: Date.now() / 1000 }))
    await writeFile(join(dir, 'result.json'), JSON.stringify({ hash, state: 'succeeded', receipt }))
    await tick(ctx, id)
    const result = await current()
    assert.equal(result.execution, 'succeeded')
    assert.equal(result.ingestion, variant === 'original' ? 'verified' : 'pending', result.error)
    assert.equal((await work()).kind, variant === 'original' ? 'decision' : 'ingest')
    assert.equal(!!result.receipt, variant === 'original')
  }
})
