import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { verifiedOutput } from '../server/verifiedOutput'
import { activeBinding } from '../src/domain/bindings'
import {
  normalizeResources,
  sharedResources,
  stages,
  resourcesFor,
  saveResources,
  usesExampleResources,
} from '../src/domain/cloud'
import { advance } from '../src/domain/engine'
import {
  environmentExport,
  mappingProblem,
  prepareEnvironmentHandoff,
  handoffStatus,
  projectReleases,
  releaseProblem,
  servingRelease,
  simulateRelease,
  sourceForStage,
  type Destination,
  type EnvironmentHandoff,
} from '../src/domain/environments'
import {
  environmentIncumbent,
  environmentRunProblem,
  judge,
  simulateEnvironment,
  stagePins,
  stageRecipe,
} from '../src/domain/environmentRuns'
import { challengerExample, submitChallenger } from '../src/domain/releases'
import { makeSeed } from '../src/domain/seed'
import { monitoredModel } from '../src/domain/modelMonitoring'
import type { Database, Project } from '../src/domain/types'

test('verified Vertex outputs read the report generation recorded when first verified', async () => {
  const binding = activeBinding('qa')
  const run = 'projects/' + binding.project + '/locations/' + binding.region + '/pipelineJobs/qa-test'
  const producer = 'qa-validator'
  const original = JSON.stringify({ outcome: 'passed' })
  const savedReport = {
    uri: 'gs://' + binding.artifactBucket + '/output/qa.json', generation: '17',
    sha256: createHash('sha256').update(original).digest('hex'),
  }
  const authorize = async () => async (address: URL | string) => {
    const url = new URL(address)
    if (url.hostname.endsWith('-aiplatform.googleapis.com'))
      return Response.json({
        name: run, serviceAccount: producer, state: 'PIPELINE_STATE_SUCCEEDED',
        jobDetail: { taskDetails: [{ outputs: { qa_result: { artifacts: [
          { uri: savedReport.uri, metadata: { sha256: savedReport.sha256 } },
        ] } } }] },
      })
    const generation = url.searchParams.get('generation') ?? '18'
    if (url.searchParams.get('alt') === 'media') {
      assert.equal(url.searchParams.get('ifGenerationMatch'), generation)
      return new Response(generation === '17' ? original : '{}')
    }
    return Response.json({ generation, size: original.length })
  }
  const input = { binding, run, producer, output: 'qa_result' } as const
  const output = await verifiedOutput({ ...input, savedReport }, authorize)
  assert.deepEqual(output.report, savedReport)
  assert.deepEqual(output.value, { outcome: 'passed' })
  await assert.rejects(verifiedOutput(input, authorize), /differs from the digest/)
})

function request(db: Database, p: Project, stage: Destination) {
  const source = sourceForStage(db, p, stage)
  assert.ok(source)
  return {
    projectId: p.id,
    stage,
    decisionId: source.decisionId,
    qaId: source.qaId,
    resources: resourcesFor(p, stage),
  }
}

test('Dev defaults to existing settings and all environment resource bindings can change independently', () => {
  const [p] = makeSeed().projects
  const dev = resourcesFor(p, 'dev'),
    qa = resourcesFor(p, 'qa'),
    prod = resourcesFor(p, 'prod')
  assert.equal(dev.bucketProjectId, 'ml-lifecycle-dev')
  for (const stage of stages) {
    const resource = resourcesFor(p, stage)
    assert.equal(resource.pipelineProjectId, 'ml-lifecycle-' + stage)
    assert.equal(resource.bucketProjectId, resource.pipelineProjectId)
    assert.equal(resource.artifactProjectId, resource.pipelineProjectId)
    assert.equal(resource.bigQueryDataset, 'model_lifecycle')
    assert.equal(resource.bigQueryProjectId, resource.pipelineProjectId)
    assert.equal(resource.bigQueryJobProjectId, resource.pipelineProjectId)
    assert.equal(usesExampleResources(p, stage), false)
    assert.equal(mappingProblem(resource), '')
  }
  p.environments = { ...p.environments, qa: sharedResources('qa'), prod: sharedResources('prod') }
  assert.deepEqual(resourcesFor(p, 'qa'), qa)
  assert.deepEqual(resourcesFor(p, 'prod'), prod)
  assert.equal(new Set([dev, qa, prod].flatMap((r) => [r.bucketName, r.artifactBucket])).size, 6)
  assert.throws(() => normalizeResources({ ...qa, artifactProjectId: 'wrong-project' }), /belongs to ml-lifecycle-qa/)
  saveResources(p, 'qa', {
    ...qa,
    region: 'europe-west4',
    pipelineProjectId: 'custom-vertex',
    artifactBucket: 'gs://custom-artifacts/',
    bucketName: 'custom-inputs',
    bigQueryProjectId: 'custom-warehouse',
    bigQueryJobProjectId: 'custom-compute',
  })
  assert.deepEqual(resourcesFor(p, 'dev'), dev)
  assert.deepEqual(resourcesFor(p, 'prod'), prod)
  assert.equal(resourcesFor(p, 'qa').artifactBucket, 'custom-artifacts')
  assert.throws(
    () => normalizeResources({ ...qa, artifactBucket: 'gs://bucket/path' }),
    /without a folder/,
  )
  assert.throws(() => normalizeResources({ ...qa, bigQueryDataset: 'a.b.c' }), /dataset ID/)
  assert.match(mappingProblem({ ...qa, bigQueryProjectId: '', bigQueryDataset: 'model_results' }), /BigQuery/)
  assert.equal(
    mappingProblem({ ...qa, bigQueryProjectId: '', bigQueryDataset: '', bigQueryJobProjectId: '' }),
    '',
  )
})

test('Prod freezes the QA-tested champion while Dev advances, and later resource edits preserve history', () => {
  const db = makeSeed(),
    p = db.projects[0]
  const input = request(db, p, 'qa'),
    qa = prepareEnvironmentHandoff(db, input)
  const qaJson = environmentExport(db, p.id, qa.id)
  assert.equal(prepareEnvironmentHandoff(db, input).id, qa.id)
  assert.equal(sourceForStage(db, p, 'prod'), undefined)
  simulateEnvironment(db, qa.id, 'passed')
  assert.equal(qa.evaluation?.outcome, 'passed')
  assert.match(qa.evaluation!.reason, /First QA champion/)
  const qaPassed = environmentExport(db, p.id, qa.id)
  const prodInput = request(db, p, 'prod')
  const t = Date.now()
  submitChallenger(db, p.id, challengerExample(db, p), t)
  advance(db, t + 5000)
  assert.notEqual(p.championId, qa.champion.model_version_id)
  assert.throws(() => prepareEnvironmentHandoff(db, input), /source revision changed/)
  const prod = prepareEnvironmentHandoff(db, prodInput)
  assert.equal(environmentRunProblem(db, prod), '')
  const exported = environmentExport(db, p.id, prod.id)
  assert.deepEqual(exported.champion, qaJson.champion)
  assert.deepEqual(exported.qa?.destination, qaJson.destination)
  assert.equal(exported.qa?.evaluation?.outcome, 'passed')
  assert.equal(exported.qa?.training_run?.run, qa.environmentRun?.run)
  assert.equal(exported.destination.vertex.project_id,'demo-prod')
  assert.equal(qaJson.destination.vertex.project_id,'demo-qa')
  assert.notEqual(exported.destination.input_data.bucket_uri, qaJson.destination.input_data.bucket_uri)
  assert.match(
    exported.destination.artifact_store.planned_prefix,
    /^demo:\/\/prod\/releases\//,
  )
  assert.equal(prepareEnvironmentHandoff(db, prodInput).id, prod.id)
  simulateEnvironment(db, prod.id, 'passed')
  const released = environmentExport(db, p.id, prod.id)
  assert.equal(released.evaluation?.outcome, 'passed')
  assert.notEqual(released.evaluation?.model_version_id, released.qa?.evaluation?.model_version_id)
  saveResources(p, 'prod', { ...prodInput.resources, bigQueryJobProjectId: 'new-job-project' })
  assert.throws(() => prepareEnvironmentHandoff(db, prodInput), /destination configuration changed/)
  assert.deepEqual(environmentExport(db, p.id, prod.id), released)
  assert.deepEqual(environmentExport(db, p.id, qa.id), qaPassed)
  assert.throws(() => environmentExport(db, db.projects[1].id, prod.id), /could not be found/)
})

test('a failed QA run blocks Prod, a retry keeps the failure, and later runs must beat the QA champion', () => {
  const db = makeSeed(),
    p = db.projects[0]
  const input = request(db, p, 'qa'),
    qa = prepareEnvironmentHandoff(db, input)
  simulateEnvironment(db, qa.id, 'failed')
  assert.equal(qa.evaluation?.outcome, 'failed')
  assert.equal(sourceForStage(db, p, 'prod'), undefined)
  assert.match(environmentRunProblem(db, qa), /already has an evaluation/)
  assert.throws(() => simulateEnvironment(db, qa.id, 'passed'), /already has an evaluation/)
  const retry = prepareEnvironmentHandoff(db, input)
  assert.notEqual(retry.id, qa.id)
  assert.match(environmentRunProblem(db, qa), /newer handoff/)
  simulateEnvironment(db, retry.id, 'passed')
  const ready = request(db, p, 'prod')
  assert.equal(ready.qaId, retry.id)
  const prod = prepareEnvironmentHandoff(db, ready)
  assert.equal(environmentRunProblem(db, prod), '')
  // The next QA handoff is judged against QA's current champion, not Dev's score.
  saveResources(p, 'qa', { ...input.resources, region: 'us-east1' })
  const next = prepareEnvironmentHandoff(db, request(db, p, 'qa'))
  assert.equal(environmentIncumbent(db, next)?.id, retry.id)
  assert.match(environmentRunProblem(db, prod), /QA must pass/)
  assert.throws(() => prepareEnvironmentHandoff(db, ready), /QA has not passed/)
  simulateEnvironment(db, next.id, 'failed')
  assert.equal(next.evaluation?.incumbent?.handoffId, retry.id)
  assert.match(next.evaluation!.reason, /Does not beat QA's current champion/)
})

test('the champion rule judges each environment against its own champion', () => {
  const policy = { direction: 'maximize', mode: 'absolute', threshold: 0.01, label: 'ROC AUC' } as const
  assert.deepEqual(judge(policy, 'qa', 0.71, undefined).outcome, 'passed')
  const incumbent = { modelVersion: 'old', score: 0.7, rows: 81 }
  assert.equal(judge(policy, 'prod', 0.705, incumbent).outcome, 'failed')
  assert.equal(judge(policy, 'prod', 0.711, incumbent).outcome, 'passed')
  assert.match(judge(policy, 'prod', 0.70, incumbent).reason, /Does not beat Prod's current champion \(0\.7000\) by at least 0\.010/)
  const relative = { ...policy, direction: 'minimize', mode: 'percentage', threshold: 5 } as const
  assert.equal(judge(relative, 'qa', 0.94, { ...incumbent, score: 1 }).outcome, 'passed')
  assert.equal(judge(relative, 'qa', 0.96, { ...incumbent, score: 1 }).outcome, 'failed')
})

function liveHandoff(stage: Destination, promotedData?: EnvironmentHandoff['promotedData']) {
  const db = makeSeed(),
    p = db.projects[0]
  const handoff = prepareEnvironmentHandoff(db, request(db, p, 'qa'))
  return { ...handoff, stage, projectId: 'hospitalization-60d', promotedData } as EnvironmentHandoff
}

test('an environment reruns the recorded Dev recipe on the data promoted with its handoff', () => {
  const binding = activeBinding('qa')
  const handoff = liveHandoff('qa')
  const digest = binding.template.split(':').at(-1)!
  const recipe = {
    id: 'baseline-dev', name: 'Hospitalization baseline', version: 'v1', owner: 'Model Lifecycle',
    source: 'Built-in', family: 'nearest-centroid', template: 'https://dev/template@sha256:' + digest, digest,
  } as const
  const champion = { ...handoff.champion, provenance: { ...handoff.champion.provenance, training_recipe: recipe }, parameters: { seed: 7 } }
  const rerun = stageRecipe(champion, binding)
  assert.equal(rerun.recipe.template, binding.template)
  assert.equal(rerun.recipe.id, 'baseline-' + binding.revision)
  assert.deepEqual(rerun.parameters, { seed: 7 })
  assert.equal(rerun.note, undefined)
  assert.throws(
    () => stageRecipe({ ...champion, provenance: { ...champion.provenance, training_recipe: { ...recipe, digest: 'f'.repeat(64) } } }, binding),
    /no copy of pipeline template ffffffffffff/,
  )
  const legacy = stageRecipe({ ...handoff.champion, runtime: { framework: 'nearest-centroid' } }, binding)
  assert.match(legacy.note!, /predates recipe records/)
  assert.throws(
    () => stageRecipe({ ...handoff.champion, runtime: { framework: 'xgboost' } }, binding),
    /no recorded training recipe/,
  )
  const bound = binding.horizons['hospitalization-60d']
  const promoted = { dataset: bound.dataset, split: bound.assignment }
  const pins = stagePins(liveHandoff('qa', promoted), binding)
  assert.deepEqual(pins.input, bound.input)
  assert.deepEqual(pins.receipt, bound.receipt)
  const fresh = { ...promoted, dataset: { ...bound.dataset, generation: '42' } }
  assert.throws(() => stagePins(liveHandoff('qa', fresh), binding), /no training inputs/)
  const published = { ...fresh, input: bound.input, registration: bound.receipt }
  assert.equal(stagePins(liveHandoff('qa', published), binding).dataset.generation, '42')
  assert.throws(() => stagePins(liveHandoff('qa'), binding), /predates data promotion/)
})

test('saved default templates follow active infrastructure and customized destinations keep their values', () => {
  const [project] = makeSeed().projects
  const old = {
    pipelineProjectId: 'example-ml-qa', region: 'us-central1',
    bucketProjectId: 'example-data-qa', bucketName: 'example-observations-qa',
    artifactProjectId: 'example-models-qa', artifactBucket: 'example-model-artifacts-qa',
    bigQueryProjectId: 'example-analytics-qa', bigQueryDataset: 'model_results',
    bigQueryJobProjectId: 'example-compute-qa',
  }
  const current = resourcesFor(project, 'qa')
  saveResources(project, 'qa', old)
  assert.deepEqual(resourcesFor(project, 'qa'), current)
  assert.equal(usesExampleResources(project, 'qa'), false)
  const custom = { ...old, region: 'us-east1' }
  saveResources(project, 'qa', custom)
  assert.deepEqual(resourcesFor(project, 'qa'), custom)
  assert.equal(usesExampleResources(project, 'qa'), true)
})

test('a Prod release is recorded once, in deployment order, and only the newest one shows as serving', () => {
  const db = makeSeed(),
    p = db.projects[0]
  const t0 = Date.parse('2026-11-01T09:00:00Z')
  assert.equal(monitoredModel(db, p)!.serving, false)
  const qa = prepareEnvironmentHandoff(db, request(db, p, 'qa'))
  const after = (h: EnvironmentHandoff, minutes: number) =>
    new Date(Date.parse(h.evaluation!.recorded_at) + minutes * 60_000).toISOString()
  assert.match(releaseProblem(db, qa, new Date(t0).toISOString())!, /Only a Prod handoff/)
  simulateEnvironment(db, qa.id, 'passed', t0)
  const first = prepareEnvironmentHandoff(db, request(db, p, 'prod'))
  assert.match(releaseProblem(db, first, new Date(t0).toISOString())!, /Prod has not passed/)
  assert.throws(() => simulateRelease(db, first.id), /Prod has not passed/)
  simulateEnvironment(db, first.id, 'passed', t0 + 60_000)
  // A release cannot predate the Prod evaluation it deploys.
  assert.match(releaseProblem(db, first, after(first, -1))!, /earlier than the Prod evaluation/)
  const exported = JSON.stringify(environmentExport(db, p.id, first.id))
  simulateRelease(db, first.id, Date.parse(after(first, 30)))
  assert.equal(JSON.stringify(environmentExport(db, p.id, first.id)), exported)
  assert.match(releaseProblem(db, first, after(first, 60))!, /already recorded/)
  assert.throws(() => simulateRelease(db, first.id), /already recorded/)
  assert.equal(servingRelease(db, p.id).serving?.id, first.id)
  assert.equal(servingRelease(db, p.id).previous, undefined)
  assert.equal(monitoredModel(db, p)!.label, first.evaluation!.measurement.modelVersion)
  assert.match(handoffStatus(first, db), /^Serving since Nov 1, 2026$/)

  // A later champion goes through QA and Prod again and replaces the first release.
  const t1 = Date.parse('2026-12-01T09:00:00Z')
  submitChallenger(db, p.id, challengerExample(db, p), t1)
  advance(db, t1 + 5000)
  const qa2 = prepareEnvironmentHandoff(db, request(db, p, 'qa'))
  simulateEnvironment(db, qa2.id, 'passed', t1 + 60_000)
  const second = prepareEnvironmentHandoff(db, request(db, p, 'prod'))
  simulateEnvironment(db, second.id, 'passed', t1 + 120_000)
  // The replaced handoff can no longer be released, and a backdated report cannot jump the queue.
  const third = structuredClone(first)
  third.release = undefined
  assert.match(releaseProblem(db, third, after(second, 10))!, /newer Prod handoff replaced/)
  db.environmentHandoffs!.find((h) => h.id === second.id)!.evaluation!.recorded_at = '2026-10-01T00:00:00Z'
  assert.match(releaseProblem(db, second, '2026-10-15T00:00:00Z')!, /earlier than the release now serving/)
  db.environmentHandoffs!.find((h) => h.id === second.id)!.evaluation!.recorded_at = new Date(t1 + 120_000).toISOString()
  simulateRelease(db, second.id, Date.parse(after(second, 30)))
  assert.deepEqual(projectReleases(db, p.id).map((h) => h.id), [second.id, first.id])
  assert.equal(servingRelease(db, p.id).serving?.id, second.id)
  assert.equal(servingRelease(db, p.id).previous?.id, first.id)
  assert.match(handoffStatus(second, db), /^Serving since Dec 1, 2026$/)
  assert.equal(handoffStatus(first, db), 'Released Nov 1, 2026 · replaced')
  // Input monitoring follows the deployed Prod-trained model, not the Dev champion.
  const monitored = monitoredModel(db, p)!
  assert.equal(monitored.serving, true)
  assert.equal(monitored.label, second.evaluation!.measurement.modelVersion)
  assert.notEqual(monitored.label, db.models.find((m) => m.id === second.champion.model_version_id)?.name)
  db.mode = 'live'
  assert.throws(() => simulateRelease(db, second.id), /reported by the release workflow/)
})
