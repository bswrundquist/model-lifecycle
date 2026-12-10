import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { externalSample, ingest } from '../src/domain/imports'
import { candidateHistory } from '../src/domain/modelHistory'
import { advance, exportHandoff, matchingJob, retryJob } from '../src/domain/engine'
import {
  challengerExample,
  challengerJsonSchema,
  parseChallengerReport,
  promotionStatus,
  releaseModels,
  reportForModel,
  submitChallenger,
} from '../src/domain/releases'
import { createProject, makeSeed, refreshedEvaluation } from '../src/domain/seed'
import { activePolicy, byId } from '../src/domain/types'

test('monthly history orders candidates by UTC completion, then uses trial or registration dates for older models', () => {
  const db = makeSeed()
  const project = db.projects[0]
  const candidates = releaseModels(db, project.id)
  const trialWinner = candidates.find((model) => model.trialId)!
  const imported = candidates.find((model) => model.pipelineVersion)!
  trialWinner.createdAt = Date.UTC(2028, 2, 1)
  byId(db.trials, trialWinner.trialId!).finishedAt = Date.UTC(2027, 0, 1)
  imported.createdAt = Date.UTC(2026, 11, 31)
  imported.vertexSource = {
    run: 'run', uri: 'gs://test/report', generation: '1', sha256: 'a'.repeat(64),
    completedAt: '2027-12-31T23:30:00-02:00',
  }
  const history = candidateHistory(db, project.id)
  assert.deepEqual(history.slice(0, 2).map((row) => [row.model.id, row.month, row.dateLabel]), [
    [imported.id, '2028-01', 'Trained'],
    [trialWinner.id, '2027-01', 'Trained'],
  ])
  assert.ok(history.every((row) => row.model.projectId === project.id))
  imported.vertexSource.completedAt = 'unknown'
  const fallback = candidateHistory(db, project.id).find((row) => row.model.id === imported.id)!
  assert.deepEqual([fallback.month, fallback.dateLabel], ['2026-12', 'Registered'])
})

test('one pipeline model enters promotion without any tuning records and exports pinned release evidence', () => {
  const db = makeSeed(),
    p = db.projects[0],
    previous = p.championId,
    at = Date.now()
  const report = challengerExample(db, p)
  const counts = [db.experiments.length, db.trials.length, db.spaces.length, db.models.length]
  const m = submitChallenger(db, p.id, report, at)
  assert.deepEqual(
    [db.experiments.length, db.trials.length, db.spaces.length, db.models.length],
    [...counts.slice(0, 3), counts[3] + 1],
  )
  assert.equal(m.trialId, undefined)
  assert.equal(m.experimentId, undefined)
  assert.equal(p.championId, previous)
  assert.equal(submitChallenger(db, p.id, report, at + 1).id, m.id)
  assert.equal(promotionStatus(db, p, m.id), 'Evaluating challenger')
  advance(db, at + 5000)
  const migrated = JSON.parse(JSON.stringify(db)) as typeof db
  const again = submitChallenger(migrated, p.id, report, at + 6000)
  const decisions = migrated.decisions.filter((d) => d.challengerId === again.id)
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].improvement, 0.012)
  assert.equal(decisions[0].championId, again.id)
  const json = exportHandoff(migrated, again.id)
  assert.equal(json.pipeline_model_version_id, report.model_version_id)
  assert.equal(json.provenance.pipeline_run_ref, report.pipeline_run_ref)
  assert.equal(json.artifacts.manifest_generation, report.artifacts.manifest_generation)
  assert.equal(json.training_data.split_version_id, report.training_data!.split_version_id)
  assert.ok(!('experiment_id' in json) && !('trial_id' in json))
  assert.equal(json.schema_version, '2.0')
  assert.deepEqual(
    releaseModels(migrated, p.id).filter((item) => item.id === again.id),
    [again],
  )
  assert.equal(exportHandoff(db, previous!).selection.score, 0.8)
})

test('a resubmission cannot change the model, pinned manifest, runtime, lineage, or project decision', () => {
  const db = makeSeed(),
    p = db.projects[0],
    report = challengerExample(db, p)
  const original = submitChallenger(db, p.id, report)
  const attempts = [
    { ...report, model_version_id: 'another-model' },
    { ...report, pipeline_run_ref: 'another-run' },
    { ...report, artifacts: { ...report.artifacts, manifest_generation: '10' } },
    { ...report, runtime: { ...report.runtime, framework: 'changed' } },
    { ...report, training_data: { ...report.training_data!, prediction_horizon_days: 1 } },
    { ...report, champion_id: original.id },
    { ...report, held_out_score: 1 },
    { ...report, artifacts: { ...report.artifacts, manifest_generation: '' } },
    { ...report, project_id: db.projects[1].id },
  ]
  for (const invalid of attempts) assert.throws(() => submitChallenger(db, p.id, invalid))
  assert.deepEqual(reportForModel(original), report)
  assert.notEqual(p.championId, original.id)
})

test('a first champion and a minimized-metric nomination work without a search space', () => {
  const db = makeSeed(),
    at = Date.now(),
    forecast = db.projects[1]
  const blank = createProject(db, {
    name: 'New forecast',
    target: 'volume',
    horizon: 1,
    kind: 'Time series forecasting',
    metric: 'rmse',
    label: 'RMSE',
    direction: 'minimize',
    mode: 'absolute',
    threshold: 0.2,
    evaluation: 'initial',
  })
  assert.equal(
    db.spaces.some((s) => s.projectId === blank.id),
    false,
  )
  for (const p of [blank, forecast]) {
    const model = submitChallenger(db, p.id, challengerExample(db, p), at)
    advance(db, at + 5000)
    assert.equal(p.championId, model.id)
    const sel = exportHandoff(db, model.id).selection
    assert.equal(sel.score, 9.7)
    assert.equal(sel.observed_improvement, p === blank ? null : 0.3)
  }
})

test('missing lineage and failed jobs preserve the incumbent and recover without a second submission', () => {
  const db = makeSeed(),
    p = db.projects[0],
    incumbent = p.championId,
    at = Date.now()
  const missing = challengerExample(db, p, 'missing-lineage')
  const m = submitChallenger(db, p.id, missing, at)
  advance(db, at + 5000)
  assert.equal(p.championId, incumbent)
  assert.equal(promotionStatus(db, p, m.id), 'Awaiting comparable results')
  const complete = challengerExample(db, p)
  const fixed = submitChallenger(
    db,
    p.id,
    { ...missing, training_data: complete.training_data },
    at + 6000,
  )
  assert.equal(fixed.id, m.id)
  advance(db, at + 10000)
  assert.equal(p.championId, m.id)
  const other = submitChallenger(db, p.id, challengerExample(db, p, 'retry'), at + 12000)
  advance(db, at + 18000)
  const job = matchingJob(db, other.id, activePolicy(db, p))!
  assert.equal(job.state, 'failed')
  assert.equal(p.championId, m.id)
  retryJob(db, job.id, at + 18001)
  advance(db, at + 24000)
  assert.equal(job.state, 'completed')
  assert.equal(p.championId, m.id)
  assert.match(db.decisions.find((d) => d.challengerId === other.id)!.reason, /strictly better/)
})

test('a change of active evaluation during review scores both artifacts again before committing', () => {
  const db = makeSeed(),
    p = db.projects[0],
    at = Date.now()
  const first = submitChallenger(db, p.id, challengerExample(db, p), at)
  advance(db, at + 5000)
  const second = submitChallenger(db, p.id, challengerExample(db, p, 'reevaluation'), at + 5100)
  const updated = refreshedEvaluation(db, p)
  advance(db, at + 11000)
  assert.equal(p.championId, first.id)
  assert.equal(
    db.decisions.some((d) => d.challengerId === second.id),
    false,
  )
  assert.equal(db.jobs.filter((j) => j.evaluationId === updated.id && j.state === 'running').length, 2)
  advance(db, at + 16000)
  const d = db.decisions.find((row) => row.challengerId === second.id)!
  assert.equal(d.previousScore, 0.818)
  assert.equal(d.challengerScore, 0.824)
  assert.equal(d.improvement, 0.006)
  assert.equal(d.outcome, 'Champion retained')
  assert.equal(byId(db.projects, p.id).championId, first.id)
  assert.equal(exportHandoff(db, first.id).selection.score, 0.812)
})

test('the downloadable pipeline contract matches the intake validator', () => {
  const published = JSON.parse(
    readFileSync(new URL('../public/challenger-report.schema.json', import.meta.url), 'utf8'),
  )
  assert.deepEqual(published, challengerJsonSchema())
  assert.equal(published.additionalProperties, false)
  assert.ok(published.required && published.properties)
  assert.equal(published.required.includes('training_data'), false)
  assert.ok(!('trials' in published.properties) && !('search_space' in published.properties))
  const db = makeSeed(),
    report = challengerExample(db, db.projects[0])
  const directory = 'gs://demo-model-lifecycle/models/selected-v1/'
  assert.doesNotThrow(() =>
    parseChallengerReport({
      ...report,
      artifacts: { ...report.artifacts, model_uri: directory, preprocessing_uri: directory },
    }),
  )
  assert.throws(() =>
    parseChallengerReport({
      ...report,
      artifacts: { ...report.artifacts, model_uri: directory + '*' },
    }),
  )
})

test('historical experiment winners and new pipeline submissions share one decision per run', () => {
  const db = makeSeed(),
    p = db.projects[0]
  const legacy = db.experiments.find((e) => e.projectId === p.id && e.winnerId)!
  const old = byId(db.models, legacy.winnerId!),
    previousCount = db.decisions.length
  const replay = {
    ...challengerExample(db, p),
    model_version_id: old.id,
    name: old.name,
    artifacts: old.artifacts,
    runtime: old.runtime,
    pipeline_run_ref: old.provenance.pipeline_run_ref,
  }
  assert.equal(submitChallenger(db, p.id, replay).id, old.id)
  assert.equal(exportHandoff(db, old.id).schema_version, '1.0')
  assert.equal(db.decisions.length, previousCount)
  assert.throws(
    () =>
      submitChallenger(db, p.id, {
        ...replay,
        artifacts: { ...old.artifacts, manifest_generation: '99' },
      }),
    /historical/,
  )
  const direct = submitChallenger(db, p.id, challengerExample(db, p))
  const legacyFormat = { ...externalSample(db, p), pipeline_run_ref: direct.provenance.pipeline_run_ref }
  assert.throws(() => ingest(db, p.id, legacyFormat), /already submitted/)
})

test('registering previously missing training references resumes the existing challenger review', () => {
  const db = makeSeed(),
    p = db.projects[0],
    at = Date.now()
  const report = challengerExample(db, p),
    training = report.training_data!
  const dataset = { ...byId(db.datasets, training.dataset_version_id), id: 'reported-snapshot' }
  const assignment = {
    ...byId(db.assignments, training.split_version_id),
    id: 'reported-membership',
    datasetId: dataset.id,
  }
  const model = submitChallenger(
    db,
    p.id,
    {
      ...report,
      training_data: { ...training, dataset_version_id: dataset.id, split_version_id: assignment.id },
    },
    at,
  )
  const job = matchingJob(db, model.id, activePolicy(db, p))!
  assert.equal(job.state, 'blocked')
  db.datasets.push(dataset)
  db.assignments.push(assignment)
  assert.equal(advance(db, at + 1000), true)
  assert.equal(job.state, 'running')
  advance(db, at + 6000)
  assert.equal(p.championId, model.id)
  assert.equal(db.jobs.filter((j) => j.modelId === model.id).length, 1)
})
