import test from 'node:test'
import assert from 'node:assert/strict'
import {
  addEvaluation,
  compatibility,
  defaultSplit,
  discoverDataset,
  saveSplit,
  splitPreview,
} from '../src/domain/data'
import {
  advance,
  applyThreshold,
  archiveModel,
  cancelExperiment,
  eligibleTrials,
  exportHandoff,
  launch,
  matchingJob,
  retryJob,
  setPolicy,
} from '../src/domain/engine'
import { externalSample, ingest } from '../src/domain/imports'
import { createProject, launchDefaults, makeFreshWorkspace, makeSeed, refreshedEvaluation, type NewProject } from '../src/domain/seed'
import { defaultParameters, sampleParameters, saveSpace, validateParameters } from '../src/domain/spaces'
import {
  activePolicy,
  byId,
  trialsOf,
  type Database,
  type Experiment,
  type Policy,
} from '../src/domain/types'

const rule = { direction: 'maximize', threshold: 0.01, mode: 'absolute' } as const

test('stable project IDs connect external publishers and cannot overwrite another project or a workspace route', () => {
  const db = makeFreshWorkspace()
  const input: NewProject = { ...rule, name: 'Care transitions', target: 'readmission', horizon: 14,
    kind: 'Binary classification', metric: 'roc_auc', label: 'ROC AUC', evaluation: 'initial', projectId: 'readmission' }
  const p = createProject(db, input)
  assert.equal(p.id, input.projectId)
  const original = structuredClone(db)
  assert.throws(() => createProject(db, input), /already exists/)
  for (const projectId of ['projects', 'families', 'constructor', 'a/b']) {
    assert.throws(() => createProject(db, { ...input, projectId }), /project ID/)
  }
  assert.deepEqual(db, original)
})
const seed = makeSeed()
const fresh = () => structuredClone(seed)
function finish(db: Database, e: Experiment, start = e.createdAt) {
  for (let i = 1; i <= 15; i++) advance(db, start + i * 1500)
  return db.decisions.find((d) => d.experimentId === e.id)
}
function policyInputs(p: Policy) {
  return {
    metric: p.metric,
    label: p.label,
    direction: p.direction,
    mode: p.mode,
    threshold: p.threshold,
    evaluationId: p.evaluationId,
  }
}
test('absolute and percentage arithmetic requires strictly positive improvement', () => {
  assert.deepEqual(applyThreshold(0.812, 0.8, rule), {
    promote: true,
    improvement: 0.012,
    percentage: 1.5,
  })
  assert.equal(applyThreshold(0.824, 0.818, rule).promote, false)
  assert.equal(applyThreshold(0.81, 0.8, rule).promote, true)
  assert.equal(applyThreshold(0.8099999999999999, 0.8, rule).promote, false)
  assert.equal(applyThreshold(0.8, 0.8, { ...rule, threshold: 0 }).promote, false)
  assert.equal(applyThreshold(0.799, 0.8, { ...rule, threshold: 0 }).promote, false)
  assert.deepEqual(applyThreshold(9.7, 10, { ...rule, direction: 'minimize', threshold: 0.2 }), {
    promote: true,
    improvement: 0.3,
    percentage: 3,
  })
  assert.equal(applyThreshold(-9, -10, { ...rule, mode: 'percentage', threshold: 10 }).promote, true)
  assert.equal(applyThreshold(0.812, 0.8, { ...rule, mode: 'percentage', threshold: 1.5 }).promote, true)
  assert.deepEqual(applyThreshold(1, 0, { ...rule, mode: 'percentage', threshold: 0 }), {
    promote: false,
    improvement: 1,
    percentage: null,
  })
  assert.equal(applyThreshold(0, null, rule).promote, true)
  assert.throws(() => applyThreshold(NaN, 0.8, rule), /finite/)
})
test('scenario A selects the best eligible validation trial, then promotes and exports its pinned artifact', () => {
  const db = fresh(),
    p = db.projects[0],
    previous = p.championId!,
    e = launch(db, p, launchDefaults(db, p))
  assert.equal(e.winnerId, undefined)
  const decision = finish(db, e)!
  assert.equal(decision.previousScore, 0.8)
  assert.equal(decision.challengerScore, 0.812)
  assert.equal(decision.improvement, 0.012)
  assert.equal(e.winnerId, eligibleTrials(db, e)[0].modelId)
  assert.equal(p.championId, e.winnerId)
  const exported = exportHandoff(db, p.championId!)
  assert.equal(exported.selection.decision_id, decision.id)
  assert.equal(exported.artifacts.model_uri, byId(db.models, p.championId!).artifacts.model_uri)
  assert.ok(exported.artifacts.manifest_generation)
  assert.equal(exported.trial_id, byId(db.models, e.winnerId!).trialId)
  assert.equal(exportHandoff(db, previous).selection.score, 0.8)
  assert.throws(() => archiveModel(db, p.championId!), /current champion/)
  archiveModel(db, previous)
  archiveModel(db, previous)
  assert.equal(p.championId, e.winnerId)
})
test('scenario B reevaluates both artifacts on a refreshed snapshot, deduplicates reports, and retains the champion', () => {
  const db = fresh(),
    p = db.projects[0],
    run = launch(db, p, launchDefaults(db, p))
  finish(db, run)
  const champion = p.championId!,
    training = structuredClone(byId(db.models, champion).training),
    prior = exportHandoff(db, champion)
  const next = refreshedEvaluation(db, p)
  const report = externalSample(db, p),
    e = ingest(db, p.id, report)
  assert.equal(p.championId, champion)
  assert.deepEqual(
    db.jobs.filter((j) => j.evaluationId === next.id).map((j) => j.state),
    ['running', 'running'],
  )
  const before = { trials: db.trials.length, models: db.models.length }
  ingest(db, p.id, report)
  assert.equal(db.trials.length, before.trials)
  assert.equal(db.models.length, before.models)
  const decision = finish(db, e)!
  assert.equal(decision.outcome, 'Champion retained')
  assert.equal(decision.previousScore, 0.818)
  assert.equal(decision.challengerScore, 0.824)
  assert.equal(decision.improvement, 0.006)
  assert.equal(decision.evaluationId, next.id)
  assert.equal(p.championId, champion)
  assert.deepEqual(byId(db.models, champion).training, training)
  ingest(db, p.id, report)
  assert.equal(db.decisions.filter((d) => d.experimentId === e.id).length, 1)
  assert.equal(prior.selection.score, 0.812)
  const reloaded = JSON.parse(JSON.stringify(db)) as Database
  assert.equal(exportHandoff(reloaded, champion).selection.decision_id, prior.selection.decision_id)
})
test('scenario C minimizes RMSE on chronological membership', () => {
  const db = fresh(),
    p = db.projects[1],
    e = launch(db, p, launchDefaults(db, p)),
    d = finish(db, e)!
  assert.equal(d.previousScore, 10)
  assert.equal(d.challengerScore, 9.7)
  assert.equal(d.improvement, 0.3)
  assert.equal(d.outcome, 'Champion updated')
  assert.equal(
    byId(db.definitions, byId(db.assignments, e.context.assignmentId).definitionId).config.strategy,
    'time',
  )
  assert.equal(e.winnerId, eligibleTrials(db, e)[0].modelId)
})
test('external reports merge by provider identity and wait for finalization', () => {
  const db = fresh(),
    p = db.projects[0],
    e = ingest(db, p.id, externalSample(db, p, 'Running report'))
  assert.equal(e.winnerId, undefined)
  assert.equal(trialsOf(db, e.id).length, 3)
  const report = externalSample(db, p)
  report.trials.forEach((t) => {
    t.metrics[0].value = 0.85
  })
  const update = ingest(db, p.id, { ...report, champion_id: 'untrusted', minimum_improvement: 0 })
  assert.equal(update.id, e.id)
  assert.equal(trialsOf(db, e.id).length, 3)
  assert.equal(e.winnerId, trialsOf(db, e.id)[0].modelId)
  assert.notEqual(p.championId, e.winnerId)
  assert.equal(db.jobs.filter((j) => j.modelId === e.winnerId).length, 1)
  assert.equal(ingest(db, p.id, externalSample(db, p, 'Running report')).finalized, true)
})
test('incomplete and mismatched trials remain inspectable but unranked', () => {
  const db = fresh(),
    p = db.projects[0],
    bad = ingest(db, p.id, externalSample(db, p, 'Mismatched validation'))
  assert.equal(eligibleTrials(db, bad).length, 0)
  assert.equal(bad.winnerId, undefined)
  assert.equal(trialsOf(db, bad.id).filter((t) => t.modelId).length, 3)
  const r = externalSample(db, p)
  r.trials[0].artifacts = undefined
  r.trials[1].state = 'failed'
  r.trials[2].state = 'pruned'
  const e = ingest(db, p.id, r)
  assert.equal(eligibleTrials(db, e).length, 0)
  assert.equal(e.winnerId, undefined)
  const missing = externalSample(db, p, 'Finalized result', 'missing-context')
  const e2 = ingest(db, p.id, { ...missing, validation_context: undefined })
  assert.equal(e2.winnerId, undefined)
  ingest(db, p.id, missing)
  assert.ok(e2.winnerId)
})
test('missing training provenance blocks comparisons and supports a corrected report', () => {
  const db = fresh(),
    p = db.projects[0],
    old = p.championId,
    r = externalSample(db, p, 'Missing provenance'),
    e = ingest(db, p.id, r)
  const job = matchingJob(db, e.winnerId!, activePolicy(db, p))!
  assert.equal(job.state, 'blocked')
  assert.equal(finish(db, e), undefined)
  assert.equal(p.championId, old)
  assert.throws(() => retryJob(db, job.id), /provenance/)
  ingest(db, p.id, externalSample(db, p, 'Finalized result', r.external_experiment_id))
  assert.equal(job.state, 'running')
  advance(db, Date.now() + 5000)
  assert.equal(job.state, 'completed')
  assert.ok(db.decisions.some((d) => d.experimentId === e.id))
})
test('a failed evaluation preserves the incumbent and retries without retraining', () => {
  const db = fresh(),
    p = db.projects[0],
    old = p.championId,
    e = ingest(db, p.id, externalSample(db, p, 'Worker retry'))
  const before = db.trials.length
  finish(db, e)
  const job = matchingJob(db, e.winnerId!, activePolicy(db, p))!
  assert.equal(job.state, 'failed')
  assert.equal(p.championId, old)
  retryJob(db, job.id)
  advance(db, Date.now() + 4000)
  assert.equal(job.state, 'completed')
  assert.equal(job.attempts, 2)
  assert.equal(db.trials.length, before)
})
test('open comparisons use active policy and evaluation while preserving prior decision snapshots', () => {
  const db = fresh(),
    p = db.projects[0],
    old = structuredClone(db.decisions),
    e = ingest(db, p.id, externalSample(db, p)),
    oldPolicy = activePolicy(db, p)
  const v = refreshedEvaluation(db, p),
    newPolicy = setPolicy(db, p, { ...policyInputs(oldPolicy), evaluationId: v.id, threshold: 1 })
  advance(db, Date.now() + 5000)
  assert.equal(
    db.decisions.some((d) => d.experimentId === e.id),
    false,
  )
  advance(db, Date.now() + 10000)
  const d = db.decisions.find((d) => d.experimentId === e.id)!
  assert.equal(d.policy.id, newPolicy.id)
  assert.equal(d.evaluationId, v.id)
  assert.equal(d.outcome, 'Champion retained')
  assert.deepEqual(db.decisions.slice(0, old.length), old)
})
test('concurrent challengers compare to the champion in effect at commit', () => {
  const db = fresh(),
    p = db.projects[0],
    a = ingest(db, p.id, externalSample(db, p, 'Finalized result', 'a')),
    b = ingest(db, p.id, externalSample(db, p, 'Finalized result', 'b'))
  advance(db, Date.now() + 10000)
  const da = db.decisions.find((d) => d.experimentId === a.id)!,
    dbb = db.decisions.find((d) => d.experimentId === b.id)!
  assert.equal(da.outcome, 'Champion updated')
  assert.equal(dbb.previousChampionId, da.championId)
  assert.equal(dbb.outcome, 'Champion retained')
})
test('first champion waits for a successful held-out job; cancellation preserves logs and completed artifacts', () => {
  const db = fresh(),
    p = createProject(db, {
      name: 'Renal outcome',
      target: 'outcome_30d',
      kind: 'Binary classification',
      horizon: 30,
      metric: 'roc_auc',
      label: 'ROC AUC',
      direction: 'maximize',
      mode: 'percentage',
      threshold: 5,
      evaluation: 'initial',
    })
  saveSpace(db, p.id, 'Optional tuning study', defaultParameters)
  const e = launch(db, p, launchDefaults(db, p))
  assert.equal(p.championId, null)
  const d = finish(db, e)!
  assert.equal(d.previousScore, null)
  assert.equal(d.championId, e.winnerId)
  const rerun = launch(db, p, launchDefaults(db, p, e.id))
  advance(db, rerun.createdAt + 2000)
  advance(db, rerun.createdAt + 4000)
  cancelExperiment(db, rerun)
  assert.equal(rerun.sourceId, e.id)
  assert.equal(rerun.winnerId, undefined)
  assert.ok(trialsOf(db, rerun.id).some((t) => t.modelId))
  assert.ok(trialsOf(db, rerun.id).some((t) => t.state === 'cancelled'))
})
test('patient manifests partition every row, preserve previous IDs when extended, and detect leakage', () => {
  const db = fresh(),
    p = db.projects[0],
    a = db.assignments.find((a) => a.projectId === p.id)!,
    d = byId(db.datasets, a.datasetId),
    conf = byId(db.definitions, a.definitionId).config
  assert.equal(conf.strategy, 'patient')
  if (conf.strategy !== 'patient') throw Error()
  const preview = splitPreview(d, conf)
  assert.equal(preview.sharedPatients, 0)
  assert.equal(
    preview.stats.reduce((n, s) => n + s.rows, 0),
    d.rows,
  )
  assert.equal(
    preview.stats.reduce((n, s) => n + s.patients, 0),
    d.patients,
  )
  assert.throws(() => splitPreview(d, { ...conf, proportions: [80, 15, 15] }), /100%/)
  assert.throws(() => splitPreview(d, { ...conf, column: 'absent' }), /column/)
  const newEval = refreshedEvaluation(db, p),
    next = byId(db.assignments, newEval.assignmentId),
    membership = db.manifests[next.manifest].patientPartitions!
  assert.deepEqual(membership.slice(0, d.patients), db.manifests[a.manifest].patientPartitions)
  assert.equal(compatibility(db, p.championId!, newEval.id), '')
  const other = saveSplit(db, d.id, 'Other seed', { ...conf, seed: 103 })
  const leak = addEvaluation(db, p, other.id, 'scoring-v1')
  assert.match(compatibility(db, p.championId!, leak.id), /overlap/)
  assert.notEqual(next.datasetId, a.datasetId)
  assert.notEqual(next.manifest, a.manifest)
  assert.equal(addEvaluation(db, p, other.id, 'scoring-v1').id, leak.id)
})
test('temporal windows verify cutoffs, gaps, horizon and available labels', () => {
  const db = fresh(),
    p = db.projects[1],
    d = db.datasets.find((d) => d.projectId === p.id)!,
    conf = defaultSplit(d, p)
  if (conf.strategy !== 'time') throw Error()
  const pv = splitPreview(d, conf)
  assert.ok(pv.sharedPatients > 0)
  assert.ok(pv.stats.every((s) => s.rows > 0))
  assert.throws(() => splitPreview(d, { ...conf, gap: 10 }), /non-overlapping/)
  assert.throws(() => splitPreview(d, { ...conf, availableThrough: '2026-05-01' }), /Labels/)
  assert.throws(
    () => splitPreview(d, { ...conf, windows: [conf.windows[0], conf.windows[0], conf.windows[2]] }),
    /non-overlapping/,
  )
})
test('search spaces preserve used versions, sample supported types, and reject incompatible bounds', () => {
  const db = fresh(),
    p = db.projects[0],
    old = db.spaces[0],
    original = JSON.stringify(old)
  const next = saveSpace(
    db,
    p.id,
    old.name,
    [
      ...old.parameters,
      { name: 'weighted', type: 'boolean', description: '' },
      { name: 'objective', type: 'fixed', value: 'binary', description: '' },
    ],
    old.key,
  )
  assert.equal(next.version, old.version + 1)
  assert.equal(JSON.stringify(old), original)
  const values = sampleParameters(next.parameters, 4)
  assert.equal(values.objective, 'binary')
  assert.equal(typeof values.weighted, 'boolean')
  for (const param of [
    { type: 'integer', min: 1.2, max: 3 },
    { type: 'float', min: 1, max: 0 },
    { type: 'float', min: 1, max: 4, log: true, step: 1 },
    { type: 'categorical', choices: ['x', 'x'] },
  ])
    assert.throws(() => validateParameters([{ name: 'v', description: '', ...param }]))
})
test('file manifests pin generations and imported search spaces are reused on repeated reports', () => {
  const db = fresh(),
    p = db.projects[0],
    d = discoverDataset(db, p, 'Snapshot', 'gs://demo-fixtures/cohort/*.parquet')
  assert.ok(d.files.every((f) => f.generation && !f.uri.includes('*')))
  assert.equal(
    d.files.reduce((n, f) => n + f.rows, 0),
    d.rows,
  )
  assert.throws(() => discoverDataset(db, p, 'Bad', 'https://bucket/'), /GCS/)
  const r = {
    ...externalSample(db, p),
    search_space: {
      name: 'Remote space',
      parameters: [{ name: 'depth', type: 'integer', min: 2, max: 6, description: 'Depth' }],
    },
    search_space_id: undefined,
  }
  const e = ingest(db, p.id, r),
    count = db.spaces.length
  ingest(db, p.id, r)
  assert.equal(db.spaces.length, count)
  assert.equal(byId(db.spaces, e.searchSpaceId).source, 'Reported externally')
})

test('late artifact registration preserves the finalized ranking and still retains the model', () => {
  const db = fresh(),
    p = db.projects[0],
    report = externalSample(db, p)
  const later = structuredClone(report),
    delayed = report.trials[2]
  delayed.artifacts = undefined
  const e = ingest(db, p.id, report),
    originalWinner = e.winnerId
  finish(db, e)
  ingest(db, p.id, later)
  const trial = trialsOf(db, e.id)[2]
  assert.ok(trial.modelId)
  assert.equal(eligibleTrials(db, e)[0].modelId, originalWinner)
  assert.equal(
    eligibleTrials(db, e).some((t) => t.id === trial.id),
    false,
  )
  assert.equal(db.decisions.filter((d) => d.experimentId === e.id).length, 1)
})

test('zero-baseline percentage comparisons record a retained decision with an explicit remedy', () => {
  const db = fresh(),
    p = db.projects[0],
    old = activePolicy(db, p)
  const ev = refreshedEvaluation(db, p),
    first = byId(db.models, p.championId!)
  first.fixtureScore = -ev.offset
  setPolicy(db, p, { ...policyInputs(old), evaluationId: ev.id, mode: 'percentage', threshold: 0 })
  const e = ingest(db, p.id, externalSample(db, p)),
    d = finish(db, e)!
  assert.equal(d.previousScore, 0)
  assert.equal(d.percentage, null)
  assert.equal(d.championId, first.id)
  assert.match(d.reason, /absolute threshold/)
  assert.equal(d.outcome, 'Champion retained')
})
