import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { atomic, database, persistShared, readShared } from '../server/workspace'
import { getLaunch, pipelineCapability, registerTemplate } from '../server/pipelines'
import { serializedReceipt } from '../server/submission'
import {
  advanceExploration,
  cancelTrial,
  experiment,
  finishExploration,
  startExploration,
  stopExploration,
} from '../server/explorations'
import type { VerifiedRun } from '../server/managedRuns'
import { reviewedSplit, type LaunchReceipt } from '../src/domain/pipelines'
import { activeBinding } from '../src/domain/bindings'
import { registerTrainingFixture } from './training-fixture'
import { compareExplorations, configurations, eligibleTrials } from '../src/domain/explorations'
import { challengerExample } from '../src/domain/releases'
import { bindingResources } from '../src/domain/bindings'

process.env.ML_WORKSPACE_DB = join(
  mkdtempSync(join(tmpdir(), 'exploration-test-')),
  'history.sqlite',
)
const { db } = readShared(),
  p = db.projects.find((p) => p.horizon === 60)!,
  b = activeBinding('dev')
registerTrainingFixture(db, p, JSON.parse(readFileSync('public' + b.horizons[p.id].url, 'utf8')))
atomic(() => persistShared(db))
const forest = registerTemplate({
  name: 'Random Forest',
  version: 'v1',
  owner: 'Test',
  family: 'random-forest',
  projects: [p.id],
  template:
    'https://us-central1-kfp.pkg.dev/ml-lifecycle-dev/model-lifecycle/forest/sha256:' +
    'e'.repeat(64),
  horizons: [60],
  targets: [p.target],
  inputContract: 'model-lifecycle-model-inputs/v1',
  scorer: 'scoring-v1',
})
const pin = { uri: 'gs://test/output', generation: '1', sha256: 'f'.repeat(64) }
database()
  .prepare('INSERT INTO pipeline_qualifications VALUES(?,?,?)')
  .run(
    forest.id,
    p.id,
    JSON.stringify({
      run: 'qualified',
      source: { ...pin, run: 'qualified' },
      parameters: { seed: 42, trees: 64, depth: 4 },
    }),
  )
const cap = pipelineCapability(db, p),
  counts = cap.assignment!.publishedAudit!.counts.validation
function configuration() {
  return {
    id: randomUUID(),
    review: reviewedSplit(cap, p.id),
    versions: cap.entries.map((v) => v.id),
    perFamily: 1,
    concurrency: 2,
    minutes: 30,
  }
}
function verified(receipt: LaunchReceipt): VerifiedRun {
  const r = challengerExample(db, p),
    id = receipt.request.id
  const source = {
    ...pin,
    run: receipt.run,
    binding: b.revision,
    recipe: receipt.recipe,
    experiment: receipt.experiment,
    parameters: receipt.parameters,
  }
  const report = {
    ...r,
    runtime: { ...r.runtime, framework: receipt.recipe.family },
    model_version_id: id,
    pipeline_run_ref: receipt.run,
  }
  return {
    name: receipt.run,
    state: 'SUCCEEDED',
    report,
    source,
    validation: {
      score: receipt.recipe.family === 'random-forest' ? 0.8 : 0.7,
      metric: 'roc_auc',
      scorer: 'scoring-v1',
      dataset: receipt.request.dataset,
      split: receipt.request.split,
      target: p.target,
      population: 'c'.repeat(64),
      rows: counts.rows,
      patients: counts.patients,
      positives: counts.positives,
      bundle: pin,
    },
  }
}
const cancel = async () => {
  throw Error('Unexpected cancellation')
}
test('Sampler freezes reproducible distinct configurations and rejects a single-fit comparison', () => {
  const config = { ...configuration(), sampler: true as const, perFamily: 3, versions: [forest.id] }
  const e = startExploration(config)
  const expected = configurations({ depth: 4, trees: 64, seed: 42 }, 3, true)
  assert.deepEqual(
    e.trials.map((t) => t.parameters),
    expected,
  )
  assert.equal(new Set(expected.map((v) => JSON.stringify(v))).size, 3)
  assert.ok(expected.some((v) => v.trees !== 64))
  assert.deepEqual(startExploration(config), e)
  assert.throws(
    () => startExploration({ ...config, id: randomUUID(), perFamily: 1 }),
    /at least two configurations/,
  )
})
test('reservation fixes the search budget and child IDs and schedules only the permitted concurrent fits', async () => {
  const config = { ...configuration(), perFamily: 3, concurrency: 1 }
  const e = startExploration(config, 1000)
  assert.equal(e.trials.length, 4)
  assert.deepEqual(startExploration(config, 2000), e)
  assert.throws(() => startExploration({ ...config, minutes: 1 }), /different budget/)
  assert.equal(new Set(e.trials.map((t) => t.id)).size, 4)
  let inspected = 0
  await advanceExploration(
    config.id,
    async (receipt) => {
      inspected++
      return verified(receipt)
    },
    cancel,
    1010,
  )
  assert.equal(inspected, 1)
  await advanceExploration(
    config.id,
    async () => {
      throw Error('No queued fit may run after expiry')
    },
    cancel,
    e.deadline + 1,
  )
  assert.equal(experiment(config.id).state, 'review')
  assert.equal(experiment(config.id).trials.filter((t) => t.state === 'failed').length, 3)
})
test('freeze all results then accept one atomic nomination and reject conflicting and late choices', async () => {
  const e = startExploration(configuration())
  assert.throws(() => finishExploration(e.request.id), /still running/)
  await advanceExploration(e.request.id, async (r) => verified(r), cancel)
  const [top, second] = eligibleTrials(experiment(e.request.id))
  assert.equal(top.recipe.family, 'random-forest')
  assert.throws(
    () => finishExploration(e.request.id, { trial: second.id, reason: '', partial: false }),
    /reason/,
  )
  const winner = { trial: top.id, reason: '', partial: false }
  const before = readShared().db.models.length
  const race = await Promise.allSettled(
    [winner, { trial: second.id, reason: 'Predeclared constraint', partial: false }, winner].map(
      (choice) => Promise.resolve().then(() => finishExploration(e.request.id, choice)),
    ),
  )
  assert.deepEqual(
    race.map((r) => r.status),
    ['fulfilled', 'rejected', 'fulfilled'],
  )
  const result = experiment(e.request.id),
    model = readShared().db.models.find((m) => m.id === result.nomination!.model)!
  assert.equal(readShared().db.models.length, before + 1)
  assert.equal(model.vertexSource?.recipe?.id, forest.id)
  assert.deepEqual(model.parameters, top.parameters)
  assert.equal(model.vertexSource?.run, top.run)
  assert.throws(() => finishExploration(e.request.id), /frozen/)
})
test('failed families stay visible and partial results need explicit acknowledgement', async () => {
  const e = startExploration(configuration())
  await advanceExploration(
    e.request.id,
    async (r) =>
      r.recipe.family === 'random-forest'
        ? { name: r.run, state: 'SUCCEEDED', error: 'Bundle digest mismatch' }
        : verified(r),
    cancel,
  )
  const result = experiment(e.request.id),
    [only] = eligibleTrials(result)
  assert.equal(result.trials.find((t) => t.state === 'failed')?.error, 'Bundle digest mismatch')
  assert.throws(
    () => finishExploration(e.request.id, { trial: only.id, reason: '', partial: false }),
    /Acknowledge/,
  )
  assert.equal(
    finishExploration(e.request.id, { trial: only.id, reason: '', partial: true }).state,
    'nominated',
  )
})
test('inconsistent validation populations cannot rank and closing seals the experiment', async () => {
  const e = startExploration(configuration())
  await advanceExploration(
    e.request.id,
    async (r) => {
      const run = verified(r)
      if (r.recipe.family === 'random-forest') run.validation!.population = 'a'.repeat(64)
      return run
    },
    cancel,
  )
  assert.equal(eligibleTrials(experiment(e.request.id)).length, 0)
  assert.throws(
    () => finishExploration(e.request.id, { trial: e.trials[0].id, reason: '', partial: true }),
    /verified trial/,
  )
  assert.equal(finishExploration(e.request.id).state, 'closed')
  assert.throws(
    () => finishExploration(e.request.id, { trial: e.trials[0].id, reason: '', partial: true }),
    /frozen/,
  )
})
test('the Dev training route and historical shared binding retain different owners', () => {
  assert.equal(bindingResources(b).pipelineProjectId, 'ml-lifecycle-dev')
  assert.equal(b.runner, 'ml-challenger-runner@ml-lifecycle-dev.iam.gserviceaccount.com')
})

test('operator stop drops the queue immediately and keeps completed trials for review', async () => {
  const config = { ...configuration(), concurrency: 1, perFamily: 3 }
  const e = startExploration(config, 1000)
  await advanceExploration(config.id, async (r) => verified(r), cancel, 1100)
  await advanceExploration(
    config.id,
    async (r) => ({ name: r.run, state: 'RUNNING' }),
    cancel,
    1200,
  )
  const stopped = stopExploration(config.id, 1300)
  assert.deepEqual(
    stopped.trials.map((t) => t.state),
    ['succeeded', 'running', 'cancelled', 'cancelled'],
  )
  assert.deepEqual(stopExploration(config.id, 1450), stopped)
  for (const trial of stopped.trials.slice(2)) assert.equal(getLaunch(trial.id)?.state, 'failed')
  let cancellationChecks = 0
  for (const status of ['pending', 'stopped'] as const) {
    await advanceExploration(
      config.id,
      async () => {
        throw Error('A stop must not submit any more jobs')
      },
      async (receipt, deadline) => {
        cancellationChecks++
        assert.equal(deadline, 1300)
        assert.equal(receipt.run, e.trials[1].run)
        return status
      },
      1500,
    )
  }
  assert.equal(cancellationChecks, 2)
  const final = experiment(config.id)
  assert.equal(final.state, 'review')
  assert.deepEqual(
    final.trials.map((t) => t.state),
    ['succeeded', 'cancelled', 'cancelled', 'cancelled'],
  )
  assert.equal(eligibleTrials(final).length, 1)
  const beforeStart = stopExploration(startExploration(configuration()).request.id)
  assert.equal(beforeStart.state, 'review')
  assert.ok(beforeStart.trials.every((t) => t.state === 'cancelled'))
})

test('cancel sends one Vertex request to the matching job and waits for terminal confirmation', async () => {
  const e = startExploration(configuration())
  const receipt = getLaunch(e.trials[0].id)!.receipt
  const labels = {
    ml_receipt: createHash('sha256').update(serializedReceipt(receipt)).digest('hex').slice(0, 63),
  }
  let state = 'PIPELINE_STATE_RUNNING'
  const job = () => ({ state, name: receipt.run, serviceAccount: receipt.runner, labels })
  let calls = 0
  const read = async (url: URL, options?: RequestInit) => {
    if (options?.method === 'POST') {
      assert.equal(url.pathname, '/v1/' + receipt.run + ':cancel')
      calls++
      return Response.json({})
    }
    return Response.json(job())
  }
  assert.equal(await cancelTrial(receipt, 2000, read, 3000), 'pending')
  state = 'PIPELINE_STATE_CANCELLING'
  assert.equal(await cancelTrial(receipt, 2000, read, 4000), 'pending')
  state = 'PIPELINE_STATE_CANCELLED'
  assert.equal(await cancelTrial(receipt, 2000, read, 5000), 'stopped')
  assert.equal(calls, 1)
  const missing = async () => new Response(null, { status: 404 })
  assert.equal(await cancelTrial(receipt, 2000, missing, 5000), 'pending')
  assert.equal(await cancelTrial(receipt, 2000, missing, 103000), 'stopped')
  await assert.rejects(
    cancelTrial(receipt, 2000, async (_url, options) => {
      assert.equal(options?.method, undefined)
      return Response.json({ ...job(), labels: {} })
    }),
    /differs/,
  )
})

test('cross-exploration ranking honors metric direction and requires the same completed evaluation population', async () => {
  async function measured(score: number) {
    const e = startExploration(configuration())
    await advanceExploration(
      e.request.id,
      async (receipt) => {
        const run = verified(receipt)
        run.validation!.score = score
        return run
      },
      cancel,
    )
    return experiment(e.request.id)
  }
  const lower = await measured(0.7)
  const higher = await measured(0.8)
  assert.equal(compareExplorations([lower, higher])?.[0].exploration.request.id, higher.request.id)
  lower.direction = higher.direction = 'minimize'
  assert.equal(compareExplorations([higher, lower])?.[0].exploration.request.id, lower.request.id)
  assert.equal(compareExplorations([higher, { ...lower, state: 'running' }]), null)
  for (const trial of lower.trials) trial.result!.population = 'd'.repeat(64)
  assert.equal(compareExplorations([higher, lower]), null)
})

test('review all freezes one fit for every enabled version, including versions of the same family', () => {
  const another = registerTemplate({
    ...Object.fromEntries(
      Object.entries(forest).filter(
        ([key]) => !['id', 'binding', 'digest', 'source'].includes(key),
      ),
    ),
    name: 'Second forest',
    version: 'v2',
    template: forest.template.replace('e'.repeat(64), 'd'.repeat(64)),
  })
  database()
    .prepare(
      'INSERT INTO pipeline_qualifications SELECT ?, project, body FROM pipeline_qualifications WHERE version=?',
    )
    .run(another.id, forest.id)
  const versions = pipelineCapability(db, p)
    .entries.filter((v) => v.status === 'enabled')
    .map((v) => v.id)
  assert.ok(versions.includes(another.id))
  const all = { ...configuration(), allVersions: true as const, versions }
  const e = startExploration(all)
  assert.deepEqual(
    e.trials.map((trial) => trial.recipe.id),
    versions,
  )
  assert.throws(
    () => startExploration({ ...all, id: randomUUID(), versions: [forest.id] }),
    /changed/,
  )
  assert.throws(() => startExploration({ ...all, id: randomUUID(), perFamily: 2 }), /changed/)
})
