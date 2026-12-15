import { verifyRelease } from '../server/releaseConsumer'
import assert from 'node:assert/strict'
import test from 'node:test'
import { activeBinding, bindingForRun, bindingResources, matchesBinding } from '../src/domain/bindings'
import { comparable, decisionKind, decisionPopulation } from '../src/domain/evidence'
import { evaluationPredictors, updateProjectNames } from '../src/domain/families'
import { approvedFor } from '../src/domain/equivalence'
import { advance, exportHandoff, recordHeldOutResult } from '../src/domain/engine'
import { mergeHistory, migrateHistory } from '../src/domain/migration'
import { createProject, makeFreshWorkspace, makeSeed } from '../src/domain/seed'
import { registerTrainingFixture } from './training-fixture'
import { pendingChallengers, submitChallenger, challengerExample } from '../src/domain/releases'
import { trainingCapability } from '../src/domain/preflight'
import {
  environmentExport,
  prepareEnvironmentHandoff,
  sourceForStage,
} from '../src/domain/environments'
import { resourcesFor } from '../src/domain/cloud'
import { activePolicy } from '../src/domain/types'
import {
  devScore,
  judge,
  recordEnvironmentEvaluation,
  recordEnvironmentRun,
  stageRecipe,
  type EnvironmentEvaluation,
} from '../src/domain/environmentRuns'
import type { EnvironmentHandoff } from '../src/domain/environments'
import receipt from '../public/datasets/dev/patient-observations-60d.json'
import receipt90 from '../public/datasets/dev/patient-observations-90d.json'
import { proofFor } from './evidence-fixture'
import hospitalizationAuc from '../infra/hospitalization-auc-specs.json' with { type: 'json' }

test('correcting project names preserves stored history and rejects collisions or stale edits', () => {
  const db = makeSeed()
  const project = db.projects.find((p) => p.id === 'hospitalization-30d')!
  const original = { name: project.name, family: project.family, outcome: project.outcome }
  const changes = { name: 'Peritoneal Dialysis', family: 'Modality Change', outcome: original.outcome }
  const expected = structuredClone(db)
  Object.assign(expected.projects.find((p) => p.id === project.id)!, changes)
  updateProjectNames(db, project.id, original, changes)
  updateProjectNames(db, project.id, original, changes)
  assert.deepEqual(db, expected)
  assert.throws(
    () => updateProjectNames(db, project.id, original, { ...changes, name: 'Other' }),
    /changed in another tab/,
  )
  const forecast = db.projects.find((p) => p.id === 'treatment-volume')!
  forecast.horizon = project.horizon
  assert.throws(
    () => updateProjectNames(db, forecast.id, forecast, { ...changes, family: 'modality change' }),
    /already has a model/,
  )
  assert.equal(forecast.family, undefined)
  forecast.horizon = 1
  updateProjectNames(db, forecast.id, forecast, {
    ...changes,
    name: forecast.name,
    family: 'modality change',
  })
  assert.equal(forecast.family, 'Modality Change')
})

test('predictor groups follow active datasets and preserve distinct horizon feature sets', () => {
  const db = makeFreshWorkspace()
  for (const input of [receipt, receipt90]) {
    registerTrainingFixture(db, db.projects.find((p) => p.id === input.snapshot.project)!, input)
  }
  const features = receipt.snapshot.features.toSorted()
  assert.deepEqual(evaluationPredictors(db, db.projects), [{ columns: features, horizons: [60, 90] }])
  const dataset = db.datasets.find((d) => d.projectId === receipt90.snapshot.project)!
  dataset.published!.features = ['age_years']
  assert.deepEqual(evaluationPredictors(db, db.projects), [
    { columns: features, horizons: [60] }, { columns: ['age_years'], horizons: [90] },
  ])
})

test('family work excludes decided and archived nominations and the score keeps its original population', () => {
  const { db, p, j, result, report } = setup()
  recordHeldOutResult(db, j.id, result)
  const decided = db.decisions[0]
  const pending = submitChallenger(db, p.id, { ...report, pipeline_run_ref: 'pending', model_version_id: 'pending' })
  assert.deepEqual(pendingChallengers(db, p.id).map((m) => m.id), [pending.id])
  pending.archived = true
  assert.deepEqual(pendingChallengers(db, p.id), [])
  const policy = db.policies.find((v) => v.id === p.policyId)!
  policy.evaluationId = ''
  assert.equal(decisionPopulation(db, decided).counts?.positives, 25)
  assert.deepEqual(evaluationPredictors(db, [p]), [])
})

function setup() {
  const db = makeFreshWorkspace(),
    p = db.projects.find((p) => p.horizon === 60)!
  registerTrainingFixture(db, p, receipt)
  const report = challengerExample(db, p)
  report.runtime.framework = 'nearest-centroid'
  const source = {
    recipe: { id:'registered', name:'Centroid', owner:'Data science', version:'v1', source:'Built-in' as const, family:'nearest-centroid' as const,
      template:activeBinding('dev').template, digest:activeBinding('dev').template.split(':').at(-1)! },
    uri: 'gs://test-evidence/train',
    generation: '2',
    sha256: 'c'.repeat(64),
    run: report.pipeline_run_ref,
  }
  const model = submitChallenger(db, p.id, report, 100, source),
    j = db.jobs.find((x) => x.modelId === model.id)!
  const result = {
    modelVersion: report.model_version_id,
    datasetId: model.training!.datasetId,
    splitId: model.training!.assignmentId,
    metric: 'roc_auc',
    scoringId: 'scoring-v1',
    rows: 81,
    score: 0.75,
    proof: proofFor(report),
  }
  return { db, p, report, source, model, j, result }
}
test('manual live import, including a demo example, stays pending after every clock tick', () => {
  const { db, p, report } = setup()
  const manual = submitChallenger(db, p.id, {
    ...report,
    pipeline_run_ref: 'manual',
    model_version_id: 'manual',
  })
  advance(db, Date.now() + 100000)
  assert.equal(manual.fixtureScore, undefined)
  assert.equal(p.championId, null)
  assert.equal(db.jobs.find((j) => j.modelId === manual.id)?.state, 'blocked')
})
test('historical migration preserves revisions, marks fixtures, and rejects conflicting profiles', () => {
  const seed = makeSeed(),
    raw = JSON.stringify(seed),
    migrated = migrateHistory(raw)
  assert.equal(migrated.decisions.length, seed.decisions.length)
  assert.equal(migrated.decisions[0].revision, seed.decisions[0].revision)
  assert.equal(decisionKind(migrated.decisions[0]), 'simulated')
  const d = migrated.decisions[0]
  seed.jobs = seed.jobs.filter((j) => j.modelId !== d.challengerId)
  assert.equal(decisionKind(migrateHistory(JSON.stringify(seed)).decisions[0]), 'legacy-unverified')
  const shared = mergeHistory(makeFreshWorkspace(), migrated)
  assert.deepEqual(mergeHistory(shared, migrated), shared)
  const fork = structuredClone(migrated)
  fork.projects[0].championId = d.challengerId
  assert.throws(() => mergeHistory(shared, fork), /different champion/)
})
test('a relocation needs approval scoped to the exact population, target, scorer and physical splits', () => {
  const { result } = setup()
  const rel = {
    project: result.proof.modelProject,
    target: result.proof.target,
    horizon: 60,
    approvedBy: 'data-owner',
    evidence: result.proof.report,
    source: { dataset: result.datasetId, split: result.splitId },
    destination: { dataset: 'relocated', split: 'new' },
    rows: 81,
    scoringSpec: result.proof.scoringSpec.sha256,
    population: result.proof.populationSha256,
  }
  assert.equal(approvedFor(result, 'relocated', 'new'), false)
  assert.equal(approvedFor(result, 'relocated', 'new', [rel]), true)
  assert.equal(approvedFor(result, 'relocated', 'new', [{ ...rel, target: 'hospitalized_90d' }]), false)
  assert.equal(
    comparable(result, { ...result, proof: { ...result.proof, populationSha256: 'f'.repeat(64) } }),
    false,
  )
})
test('held-out ROC AUC accepts the two registered prediction adapters on the same approved population', () => {
  const { result } = setup()
  const withSpec = (sha256: string) => ({
    ...result,
    proof: { ...result.proof, scoringSpec: { ...result.proof.scoringSpec, sha256 } },
  })
  const baseline = withSpec(hospitalizationAuc.centroid)
  const forest = withSpec(hospitalizationAuc.probability)
  assert.equal(comparable(baseline, forest), true)
  assert.equal(comparable(forest, baseline), true)
  assert.equal(comparable(baseline, withSpec('9'.repeat(64))), false)
  assert.equal(comparable(baseline, { ...forest, splitId: 'different' }), false)
  assert.equal(comparable(baseline, { ...forest, scoringId: 'other' }), false)
})

test('a custom project compares a centroid champion and a tree on its published feature contract', t => {
  const db = makeFreshWorkspace()
  const binding = activeBinding('dev')
  const id = 'severity-risk'
  const target = 'severity_outcome'
  const publication = {
    ...receipt,
    snapshot: { ...receipt.snapshot, project: id, target, features: ['severity_score'],
      schema: { ...receipt.snapshot.schema, severity_score: 'Float64', [target]: 'Int8' } },
  }
  // The operator derives these hashes from scoring-v1 with ordered feature severity_score.
  const scoringSpecs = {
    centroid: '2097d4e781eb517c4d5fde710b9e8dd0c941c67ab7fc6572c46e260786b2dabd',
    probability: '519b7935ad34ff1da3912783bbe31ba4fab9b8b1fd0172841c2c6240397365cf',
  }
  binding.horizons[id] = { ...binding.horizons[receipt.snapshot.project], horizon: 60, target, scoringSpecs }
  t.after(() => { delete binding.horizons[id] })
  const project = createProject(db, {
    projectId: id, name: 'Severity risk', target, horizon: 60, kind: 'Binary classification',
    evaluation: 'initial', metric: 'roc_auc', label: 'ROC AUC', direction: 'maximize', mode: 'absolute', threshold: 0.01,
  })
  registerTrainingFixture(db, project, publication)
  function submit(family: string, score: number, spec: string) {
    const report = challengerExample(db, project)
    report.runtime.framework = family
    report.model_version_id = family
    report.pipeline_run_ref += '-' + family
    const source = { uri: 'gs://test-evidence/' + family, generation: '1', sha256: 'c'.repeat(64), run: report.pipeline_run_ref }
    const model = submitChallenger(db, project.id, report, 100, source)
    const job = db.jobs.find(row => row.modelId === model.id)!
    const proof = proofFor(report)
    proof.scoringSpec.sha256 = spec
    const result = { modelVersion: report.model_version_id, datasetId: model.training!.datasetId,
      splitId: model.training!.assignmentId, metric: 'roc_auc', scoringId: 'scoring-v1', rows: 81, score, proof }
    recordHeldOutResult(db, job.id, result)
    return { model, result }
  }
  const baseline = submit('nearest-centroid', 0.72, scoringSpecs.centroid)
  assert.equal(project.championId, baseline.model.id)
  const tree = submit('random-forest', 0.81, scoringSpecs.probability)
  assert.equal(project.championId, tree.model.id)
  assert.equal(db.decisions.at(-1)?.outcome, 'Champion updated')
  const differentSplit = { ...tree.result, splitId: 'another-split' }
  assert.equal(comparable({ ...baseline.result, splitId: differentSplit.splitId }, differentSplit), false)
  assert.equal(comparable(baseline.result, { ...tree.result, proof: { ...tree.result.proof,
    scoringSpec: { ...tree.result.proof.scoringSpec, sha256: hospitalizationAuc.probability } } }), false)
})

test('a measured champion export includes the original registered executable and nominated report', () => {
  const { db, j, result, source, model } = setup()
  const binding = activeBinding('dev')
  const recipe = {
    id: 'baseline-' + binding.revision,
    name: 'Hospitalization baseline',
    version: 'v1',
    owner: 'Model Lifecycle',
    family: 'nearest-centroid' as const,
    source: 'Built-in' as const,
    digest: binding.template.split(':').at(-1)!,
    template: binding.template,
  }
  model.vertexSource = {
    ...source,
    binding: binding.revision,
    recipe,
    experiment: 'saved-exploration',
  }
  recordHeldOutResult(db, j.id, result)
  const exported = exportHandoff(db, model.id)
  assert.deepEqual(exported.provenance.training_recipe, recipe)
  assert.equal(exported.provenance.exploration_id, 'saved-exploration')
  assert.equal(exported.provenance.vertex_job, source.run)
  assert.deepEqual(exported.provenance.nomination_report, {
    uri: source.uri,
    generation: source.generation,
    sha256: source.sha256,
  })
  assert.deepEqual(exported.parameters, {})
})
test('remeasuring an incumbent preserves its original decision and allows a verified retention at the same revision', () => {
  const { db, p, report, model, j, result, source } = setup()
  recordHeldOutResult(db, j.id, structuredClone(result), 1_000)
  const first = db.decisions[0]
  first.historical = true
  delete first.evidence!.challenger.measurement!.proof
  delete j.measurement!.proof
  const historical = structuredClone(first)
  const next = { ...report, model_version_id: 'runner-up', pipeline_run_ref: 'another-run' }
  const other = submitChallenger(db, p.id, next, 1_100, {
    ...source,
    uri: source.uri + '-2',
    run: next.pipeline_run_ref,
  })
  const attempt = db.jobs.find((job) => job.modelId === other.id)!
  recordHeldOutResult(
    db,
    attempt.id,
    { ...result, modelVersion: next.model_version_id, proof: proofFor(next), score: 0.7 },
    1_200,
  )
  assert.equal(db.decisions.length, 1)
  assert.equal(sourceForStage(db, p, 'qa'), undefined)
  recordHeldOutResult(db, j.id, result, 1_300)
  assert.deepEqual(first, historical)
  assert.equal(p.championId, model.id)
  assert.equal(p.revision, 1)
  assert.equal(db.decisions[1].outcome, 'Champion retained')
  assert.equal(
    db.decisions[1].evidence?.incumbent?.measurement?.proof?.artifact.sha256,
    result.proof.artifact.sha256,
  )
  assert.equal(sourceForStage(db, p, 'qa')?.decisionId, db.decisions[1].id)
})
test('a Prod release needs the model retrained and passing in QA and again in Prod', () => {
  const { db, p, j, result } = setup()
  recordHeldOutResult(db, j.id, result)
  const dataFor = (stage: 'qa' | 'prod') => {
    const input = activeBinding(stage).horizons[p.id]
    return { dataset: input.dataset, split: input.assignment }
  }
  const qa = prepareEnvironmentHandoff(db, {
    promotedData: dataFor('qa'),
    stage: 'qa',
    projectId: p.id,
    decisionId: db.decisions[0].id,
    resources: resourcesFor(p, 'qa'),
  })
  const evaluate = (h: EnvironmentHandoff, score: number) => {
    const policy = activePolicy(db, p)
    const run = {
      launchId: 'ml-ui-' + h.stage,
      run: 'projects/1/locations/us-central1/pipelineJobs/ml-ui-' + h.stage,
      submittedAt: '2026-12-09T00:00:00Z',
      recipe: stageRecipe(h.champion, activeBinding(h.stage)).recipe,
      parameters: {},
    }
    assert.throws(
      () => recordEnvironmentEvaluation(db, h.id, {} as EnvironmentEvaluation),
      /Train in/,
    )
    recordEnvironmentRun(db, h.id, run)
    const verdict = judge(policy, h.stage, score, undefined)
    recordEnvironmentEvaluation(db, h.id, {
      ...verdict,
      metric: policy.metric,
      measurement: { ...result, modelVersion: result.modelVersion + '-' + h.stage, score },
      dev: devScore(h.champion),
      recorded_at: '2026-12-09T00:10:00Z',
    })
  }
  assert.equal(sourceForStage(db, p, 'prod'), undefined)
  evaluate(qa, result.score - 0.001)
  const source = sourceForStage(db, p, 'prod')!
  const prod = prepareEnvironmentHandoff(db, {
    promotedData: dataFor('prod'),
    stage: 'prod',
    projectId: p.id,
    ...source,
    resources: resourcesFor(p, 'prod'),
  })
  const trusted = () => true
  const early = JSON.parse(JSON.stringify(environmentExport(db, p.id, prod.id)))
  assert.equal(early.qa.evaluation.outcome, 'passed')
  assert.throws(() => verifyRelease(db, prod.id, early, trusted))
  evaluate(prod, result.score + 0.002)
  const payload = JSON.parse(JSON.stringify(environmentExport(db, p.id, prod.id)))
  assert.equal(payload.evaluation.model_version_id, result.modelVersion + '-prod')
  assert.deepEqual(payload.evaluation.bundle, result.proof.artifact)
  verifyRelease(db, prod.id, payload, trusted)
  assert.throws(() => verifyRelease(db, prod.id, payload, () => false), /verification failed/)
  const tampered = structuredClone(payload)
  tampered.evaluation.score = 0.99
  assert.throws(() => verifyRelease(db, prod.id, tampered, trusted), /verification failed/)
})
test('binding aliases and full mapping protect training when the holdout, scoring version or cloud owner differs', () => {
  const { db, p } = setup(),
    b = activeBinding('dev')
  assert.equal(trainingCapability(db, p).ready, true)
  for (const owner of [b.project, b.number])
    assert.equal(
      bindingForRun('projects/' + owner + '/locations/' + b.region + '/pipelineJobs/trial')?.revision,
      b.revision,
    )
  assert.equal(bindingForRun('projects/unknown/locations/us-central1/pipelineJobs/trial'), undefined)
  assert.equal(matchesBinding({ ...bindingResources(b), artifactBucket: 'another-bucket' }, b), false)
  db.evaluations.find((e) => e.projectId === p.id)!.scoringId = 'scoring-v2'
  assert.match(trainingCapability(db, p).reason, /scoring-v1/)
})
test('non-binary projects are sent straight to the import path with their own reason', () => {
  const { db, p } = setup()
  p.kind = 'Regression'
  const capability = trainingCapability(db, p)
  assert.equal(capability.nextStep, 'external')
  assert.match(capability.reason, /binary classification only.*regression model.*Import pipeline report/)
})
