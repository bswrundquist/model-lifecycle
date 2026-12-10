import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomic, database, readShared } from '../server/workspace'
import { qualify } from '../server/qualification'
import {
  getLaunch,
  pipelineCapability,
  registerTemplate,
  reserveLaunch,
  resolveLaunch,
  retireVersion,
  setDefault,
  trainingReservations,
  updateLaunch,
} from '../server/pipelines'
import { registerTrainingFixture } from './training-fixture'
import { activeBinding, bindingResources, type StageBinding } from '../src/domain/bindings'
import registry from '../infra/stage-bindings.json' with { type: 'json' }
import { submitReserved } from '../server/submission'
import { createProject, makeFreshWorkspace } from '../src/domain/seed'
import { reviewedSplit, trainSchema, type Registration } from '../src/domain/pipelines'

process.env.ML_WORKSPACE_DB = join(
  mkdtempSync(join(tmpdir(), 'pipeline-catalog-')),
  'workspace.sqlite',
)
const binding = activeBinding('dev'),
  project = 'hospitalization-60d'
const draft: Registration = {
  name: 'Care analytics',
  owner: 'Model Lifecycle',
  version: 'v2',
  template:
    'https://us-central1-kfp.pkg.dev/ml-lifecycle-dev/model-lifecycle/care/sha256:' +
    'e'.repeat(64),
  family: 'nearest-centroid',
  projects: [project],
  targets: ['hospitalized_60d'],
  horizons: [60],
  inputContract: 'model-lifecycle-model-inputs/v1',
  scorer: 'scoring-v1',
}
const { db } = readShared(),
  p = db.projects.find((value) => value.id === project)!
registerTrainingFixture(db, p, JSON.parse(readFileSync('public' + binding.horizons[project].url, 'utf8')))
database().prepare('INSERT INTO revisions VALUES(2,?)').run(JSON.stringify(db))
const cap = () => pipelineCapability(db, p)

test('one bound version serves three horizons and repeated seeding preserves the project default', () => {
  for (const model of db.projects.filter((value) => binding.horizons[value.id])) {
    assert.equal(
      pipelineCapability(db, model).entries[0].digest,
      binding.template.split(':').at(-1),
    )
  }
  const before = cap()
  assert.equal(before.entries.length, 1)
  setDefault(project, before.entries[0].id, before.assignmentRevision)
  assert.equal(cap().defaultId, before.entries[0].id)
  assert.throws(() => setDefault(project, null, before.assignmentRevision), /changed/)
})
test('registration validates repository, digest, immutable version, and project contract', () => {
  for (const template of [
    draft.template.replace('ml-lifecycle-dev', 'another-project'),
    draft.template.replace(/sha256:.+/, 'latest'),
  ])
    assert.throws(() => registerTemplate({ ...draft, template }))
  assert.throws(() => registerTemplate({ ...draft, runner: 'someone' }))
  const version = registerTemplate(draft)
  assert.deepEqual(registerTemplate(draft), version)
  assert.throws(
    () =>
      registerTemplate({ ...draft, template: draft.template.replace(/e{64}$/, 'a'.repeat(64)) }),
    /new version/,
  )
  assert.equal(cap().entries.find((v) => v.id === version.id)?.status, 'draft')
  const bad = registerTemplate({ ...draft, version: 'v3', scorer: 'other' })
  assert.match(cap().entries.find((v) => v.id === bad.id)!.reason, /scoring-v1/)
  assert.throws(() => setDefault(project, version.id, cap().assignmentRevision), /enabled/)
  retireVersion(version.id)
  assert.equal(cap().entries.find((v) => v.id === version.id)?.status, 'retired')
})
test('a reserved request pins the executable and route and rejects a changed selection or stale review', () => {
  const initial = cap()
  const request = {
    ...reviewedSplit(initial, project),
    id: 'ml-ui-' + randomUUID(),
    version: initial.entries[0].id,
  }
  const receipt = reserveLaunch(request)
  assert.deepEqual(receipt.pins, binding.horizons[project])
  assert.equal(receipt.runner, binding.runner)
  setDefault(project, null, initial.assignmentRevision)
  assert.deepEqual(reserveLaunch(request), receipt)
  assert.equal(getLaunch(request.id)?.state, 'reserved')
  assert.ok(trainingReservations(project).some((r) => r.id === request.id))
  assert.ok(!trainingReservations('hospitalization-90d').some((r) => r.id === request.id))
  assert.throws(() => reserveLaunch({ ...request, version: 'other' }), /another selection/)
  for (const key of ['input', 'binding', 'split', 'dataset', 'policy'] as const)
    assert.throws(
      () => reserveLaunch({ ...request, id: 'ml-ui-' + randomUUID(), [key]: 'stale' }),
      /context changed/,
    )
  for (const key of ['runner', 'root', 'template'])
    assert.equal(trainSchema.safeParse({ ...request, [key]: 'untrusted' }).success, false)
})

test('concurrent retries after a lost acknowledgement recover exactly one original job', async () => {
  const { submitReserved } = await import('../server/submission')
  const capNow = cap()
  const request = {
    ...reviewedSplit(capNow, project),
    id: 'ml-ui-' + randomUUID(),
    version: capNow.entries[0].id,
  }
  const receipt = reserveLaunch(request)
  const remote = new Set<string>()
  await assert.rejects(
    submitReserved(receipt, async (r) => {
      remote.add(r.run)
      throw Error('timeout')
    }),
    /timeout/,
  )
  assert.equal(getLaunch(request.id)?.state, 'reserved')
  let reconciliations = 0
  const recover = async () => {
    reconciliations++
    assert.ok(remote.has(receipt.run))
    return receipt.run
  }
  assert.deepEqual(
    await Promise.all([submitReserved(receipt, recover), submitReserved(receipt, recover)]),
    [receipt.run, receipt.run],
  )
  assert.equal(reconciliations, 1)
  assert.equal(remote.size, 1)
  assert.equal(getLaunch(request.id)?.state, 'submitted')
  assert.ok(!trainingReservations(project).some((r) => r.id === request.id))
})

test('a rejected qualification stays a draft and its original receipt is recoverable after retirement', async () => {
  const entry = registerTemplate({ ...draft, version: 'failed-pilot' })
  const id = 'ml-qual-' + randomUUID()
  const request = { ...reviewedSplit(cap(), project), id, version: entry.id }
  const receipt = atomic(() => resolveLaunch(request, 'qualification'))
  database()
    .prepare('INSERT INTO pipeline_qualifications VALUES(?,?,?)')
    .run(entry.id, project, JSON.stringify({ run: receipt.run }))
  updateLaunch(id, 'failed', 'pending', 'Vertex denied the output bucket.')
  const failed = cap().entries.find((v) => v.id === entry.id)!
  assert.equal(failed.status, 'draft')
  assert.equal(failed.qualification?.run, receipt.run)
  assert.match(failed.reason, /denied the output bucket/)
  retireVersion(entry.id)
  assert.deepEqual(await qualify(entry.id, project, id), receipt)
  await assert.rejects(qualify(entry.id, 'hospitalization-30d', id), /another qualification/)
})

test('late job observations cannot undo terminal state or verified output', () => {
  const current = cap()
  const request = {
    ...reviewedSplit(current, project),
    id: 'ml-ui-' + randomUUID(),
    version: current.entries[0].id,
  }
  reserveLaunch(request)
  updateLaunch(request.id, 'running', 'pending')
  updateLaunch(request.id, 'submitted', 'pending')
  assert.equal(getLaunch(request.id)?.state, 'running')
  updateLaunch(request.id, 'completed', 'attention', 'Read timed out')
  updateLaunch(request.id, 'completed', 'verified')
  updateLaunch(request.id, 'running', 'pending')
  updateLaunch(request.id, 'completed', 'attention', 'Stale observation')
  assert.equal(getLaunch(request.id)?.output, 'verified')
  assert.equal(getLaunch(request.id)?.error, undefined)
})

test('validation scores survive feed refreshes and server restarts with the original nominee', async () => {
  const { connection, discover } = await import('../server/vertex')
  const { receiptFingerprint } = await import('../server/submission')
  const { challengerExample } = await import('../src/domain/releases')
  const current = cap()
  const request = {
    ...reviewedSplit(current, p.id),
    id: 'ml-ui-' + randomUUID(),
    version: current.entries[0].id,
  }
  const receipt = reserveLaunch(request)
  updateLaunch(request.id, 'submitted', 'pending')
  const source = {
    ...receipt.pins.input,
    run: receipt.run,
    binding: request.binding,
    recipe: receipt.recipe,
  }
  const report = { ...challengerExample(db, p), pipeline_run_ref: receipt.run }
  const validation = {
    metric: 'roc_auc' as const,
    scorer: 'scoring-v1' as const,
    score: 0.54333,
    rows: 75,
    patients: 56,
    positives: 14,
    bundle: receipt.pins.input,
    dataset: request.dataset,
    split: request.split,
    target: p.target,
    population: 'f'.repeat(64),
  }
  const labels = {
    ml_project: p.id,
    ml_binding: request.binding,
    ml_purpose: 'train',
    ml_receipt: receiptFingerprint(receipt),
  }
  const read = async () =>
    Response.json({
      pipelineJobs: [
        {
          name: receipt.run,
          state: 'PIPELINE_STATE_SUCCEEDED',
          labels,
          serviceAccount: receipt.runner,
        },
      ],
    })
  let inspections = 0
  const inspect = async () => {
    inspections++
    updateLaunch(request.id, 'completed', 'verified')
    return { name: receipt.run, state: 'SUCCEEDED', validation, report, source }
  }
  const cache = new Map()
  for (const map of [cache, cache, new Map()]) {
    const feed = await discover(connection(binding, p.id), read, map, undefined, true, inspect)
    assert.deepEqual(feed.runs[0].validation, validation)
    assert.deepEqual(feed.runs[0].report, report)
  }
  assert.equal(inspections, 1)
})

test('a bound project with a custom target can train against its exact reviewed publication', () => {
  const db = makeFreshWorkspace()
  const projectId = 'readmission-review'
  const target = 'readmitted'
  const project = createProject(db, {
    name: 'Readmission review', family: 'Readmissions', outcome: 'Inpatient return',
    target, horizon: 60, kind: 'Binary classification', label: 'ROC AUC',
    metric: 'roc_auc', direction: 'maximize', mode: 'absolute', threshold: 0.01, evaluation: 'initial',
  }, projectId)
  const previousId = 'hospitalization-60d'
  const previous = binding.horizons[previousId]
  const publication = JSON.parse(readFileSync('public' + previous.url, 'utf8')
    .replaceAll(previousId, projectId).replaceAll('hospitalized_60d', target))
  const input = {
    ...previous, receipt: publication.registration, dataset: publication.dataset,
    assignment: publication.assignments.find((a: { method: string }) => a.method === 'patient_time').manifest,
    target, horizon: project.horizon,
  }
  const route = { ...binding, revision: 'custom-input-test', horizons: { [projectId]: input } }
  project.environments = { dev: bindingResources(route) }
  registerTrainingFixture(db, project, publication)
  const capability = pipelineCapability(db, project, route)
  assert.equal(capability.ready, true)
  assert.equal(capability.entries[0].status, 'enabled')
  assert.deepEqual(capability.entries[0].targets, [target])
  project.target = 'another_label'
  assert.equal(pipelineCapability(db, project, route).ready, false)
})

test('adding another managed project preserves a qualified default and its pending fit', async () => {
  const team = registerTemplate({ ...draft, version: 'compatible-route' })
  database().prepare('INSERT INTO pipeline_qualifications VALUES(?,?,?)').run(
    team.id, project, JSON.stringify({ run: 'qualification-reference', source: { generation: '1' } }),
  )
  setDefault(project, team.id, cap().assignmentRevision)
  const before = cap()
  const baseline = before.entries.find(entry => entry.source === 'Built-in' && entry.status === 'enabled')!
  const reserve = () => reserveLaunch({
    ...reviewedSplit(before, project), version: team.id, id: 'ml-ui-' + randomUUID(),
  })
  const pending = reserve(), mismatched = reserve()
  const original = structuredClone(binding)
  const archive: Record<string, StageBinding> = registry.archive
  const previous = archive[original.revision]
  archive[original.revision] = original
  try {
    binding.revision = 'dev-test-project-added'
    binding.horizons = { ...original.horizons, 'another-project': {
      ...original.horizons[project], target: 'another_target', horizon: 14,
    } }
    const updated = cap()
    assert.equal(updated.defaultId, team.id)
    assert.deepEqual(updated.entries.find(entry => entry.id === team.id), before.entries.find(entry => entry.id === team.id))
    assert.deepEqual(updated.entries.filter(entry => entry.source === 'Built-in' && entry.status === 'enabled').map(v => v.id), [baseline.id])
    assert.equal(registerTemplate({ ...draft, version: 'compatible-route' }).id, team.id)
    await submitReserved(pending, async (receipt, recoverOnly) => {
      assert.equal(recoverOnly, false)
      assert.deepEqual(receipt, pending)
      return receipt.run
    })
    const fresh = reserveLaunch({
      ...reviewedSplit(updated, project), version: team.id, id: 'ml-ui-' + randomUUID(),
    })
    assert.equal(fresh.request.binding, binding.revision)
    assert.equal(fresh.recipe.id, team.id)
    binding.horizons[project] = { ...original.horizons[project], input: { ...original.horizons[project].input, generation: '99' } }
    assert.equal(cap().entries.find(entry => entry.id === team.id)?.status, 'incompatible')
    await submitReserved(mismatched, async (receipt, recoverOnly) => {
      assert.equal(recoverOnly, true)
      return receipt.run
    })
    binding.horizons[project] = original.horizons[project]
    binding.runner = 'changed-runner'
    assert.equal(cap().entries.find(entry => entry.id === team.id)?.status, 'incompatible')
  } finally {
    Object.assign(binding, original)
    if (previous) archive[original.revision] = previous
    else delete archive[original.revision]
  }
})
