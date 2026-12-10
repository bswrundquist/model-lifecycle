import assert from 'node:assert/strict'
import test from 'node:test'
import { comparableScores, comparisonResult } from '../src/domain/comparison'
import { proofFor } from './evidence-fixture'
import { challengerExample, reportForModel, submitChallenger } from '../src/domain/releases'
import { makeSeed } from '../src/domain/seed'
import { byId } from '../src/domain/types'

test('decision comparisons use the recorded incumbent and candidate scores after job records change', () => {
  const db = makeSeed()
  const decision = db.decisions.find((d) => d.previousChampionId && d.outcome === 'Champion retained')!
  const incumbent = byId(db.models, decision.previousChampionId!)
  const challenger = byId(db.models, decision.challengerId)
  db.jobs = db.jobs.filter((job) => job.modelId !== incumbent.id)
  const job = db.jobs.find((job) => job.modelId === challenger.id)!
  job.score = 0.001

  assert.equal(comparisonResult(db, incumbent, decision.policy, decision).score, decision.previousScore)
  assert.equal(
    comparisonResult(db, challenger, decision.policy, decision).score,
    decision.challengerScore,
  )
  assert.equal(comparisonResult(db, incumbent, decision.policy).score, undefined)
  assert.equal(comparisonResult(db, challenger, decision.policy).score, 0.001)
  assert.equal(
    comparisonResult(
      db,
      db.models.find((m) => ![incumbent.id, challenger.id].includes(m.id))!,
      decision.policy,
      decision,
    ).score,
    undefined,
  )
})

test('ranking requires complete, comparable evidence and only the demo workspace ranks simulated scores', () => {
  const db = makeSeed()
  const models = db.models.slice(0, 2)
  const simulated = models.map(() => ({ score: 0.8, kind: 'simulated' as const }))
  assert.equal(comparableScores(db, models, simulated), true)
  assert.equal(comparableScores(db, models, [simulated[0], {}]), false)
  assert.equal(
    comparableScores(db, models, [simulated[0], { score: 0.9, kind: 'legacy-unverified' }]),
    false,
  )
  assert.equal(
    comparableScores(db, models, [
      { score: 0.9, kind: 'measured' },
      { score: 1, kind: 'measured' },
    ]),
    false,
  )
  db.mode = 'live'
  assert.equal(comparableScores(db, models, simulated), false)
})

test('measured candidates rank only when both artifact proofs and scoring populations agree', () => {
  const db = makeSeed()
  const project = db.projects[0]
  db.mode = 'live'
  const models = ['one', 'two'].map((name) => {
    const report = challengerExample(db, project)
    report.model_version_id = name
    report.pipeline_run_ref = 'projects/test/locations/us-central1/pipelineJobs/' + name
    const source = {
      run: report.pipeline_run_ref,
      uri: 'gs://reports/' + name,
      sha256: 'f'.repeat(64),
      generation: '1',
    }
    return submitChallenger(db, project.id, report, 100, source)
  })
  const results = models.map((m, index) => {
    const score = 0.8 + 0.01 * index
    return {
      score,
      kind: 'measured' as const,
      measurement: {
        score,
        metric: 'roc_auc',
        scoringId: 'scoring-v1',
        modelVersion: m.pipelineVersion!,
        datasetId: m.training!.datasetId,
        splitId: m.training!.assignmentId,
        rows: 100,
        proof: proofFor(reportForModel(m)),
      },
    }
  })
  assert.equal(comparableScores(db, models, results), true)
  results[1].measurement.proof.populationSha256 = 'd'.repeat(64)
  assert.equal(comparableScores(db, models, results), false)
  results[1].measurement.proof.populationSha256 = results[0].measurement.proof.populationSha256
  results[1].measurement.proof.run = results[0].measurement.proof.run
  assert.equal(comparableScores(db, models, results), false)
})
