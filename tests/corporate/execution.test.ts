import assert from 'node:assert/strict'
import test from 'node:test'
import { executionSteps, vertexFailure } from '../../server/workbench/vertex'
import { stepStatus, trainingStatus } from '../../src/workbench/execution'

const root = 'projects/101/locations/us-central1'
const job = root + '/pipelineJobs/run-001'
const compute = root + '/customJobs/100000000000000001'
const r = {
  execution: 'running',
  jobState: 'PIPELINE_STATE_RUNNING',
  resolved: { job, pipeline: { adapter: 'healthpipe-v1' }, template: { trainerTask: 'health-train' } },
} as const

const parent = (mainJob: string) => ({
  name: job,
  jobDetail: {
    taskDetails: [
      {
        taskName: 'unregistered',
        state: 'RUNNING',
        executorDetail: { containerDetail: { mainJob: compute } },
      },
      { taskName: 'nbconvert', state: 'PENDING' },
      { taskName: 'health-train', state: 'RUNNING', executorDetail: { containerDetail: { mainJob } } },
    ],
  },
})

test('pipeline running, custom compute pending and training succeeded are separate facts', async () => {
  const calls: string[] = []
  const steps = await executionSteps(r, parent(compute), async (name) => {
    calls.push(name)
    return Response.json({ name, state: 'JOB_STATE_PENDING', jobSpec: { unapproved: 'hidden' } })
  })
  assert.deepEqual(calls, [compute])
  assert.equal(steps[0].customJob, compute)
  assert.equal(steps[0].role, 'trainer')
  assert.equal(steps[1].role, 'renderer')
  assert.ok(!JSON.stringify(steps).includes('hidden'))
  assert.equal(trainingStatus({ ...r, steps }), 'Waiting for compute')
  steps[0].computeState = 'JOB_STATE_RUNNING'
  assert.equal(trainingStatus({ ...r, steps }), 'Compute running')
  steps[0].state = 'SUCCEEDED'
  assert.equal(trainingStatus({ ...r, steps }), 'succeeded')
  assert.equal(trainingStatus({ ...r, steps, execution: 'cancel requested' }), 'cancel requested')
  assert.equal(trainingStatus({ ...r, jobState: undefined }), 'submitting')
  assert.equal(trainingStatus({ ...r, jobState: 'PIPELINE_STATE_PENDING' }), 'pipeline queued')
  assert.equal(trainingStatus(r), 'pipeline active')
})

test('step observation ignores foreign, malformed, mismatched and inaccessible compute references', async () => {
  for (const main of [
    'https://example.invalid',
    compute.replace('101/', '999/'),
    compute + '/../other',
    compute + '?fields=x',
  ]) {
    let called = false
    const [trainer] = await executionSteps(r, parent(main), async () => {
      called = true
      return Response.json({})
    })
    assert.equal(called, false)
    assert.equal(trainer.customJob, undefined)
  }
  for (const read of [
    async () => Response.json({ name: 'another', state: 'JOB_STATE_RUNNING' }),
    async () => new Response(null, { status: 403 }),
    async () => {
      throw Error('network')
    },
  ]) {
    const [trainer] = await executionSteps(r, parent(compute), read)
    assert.equal(stepStatus(trainer), 'Task active · compute state unavailable')
  }
})
test('Vertex failure guidance is specific and never repeats provider secrets or patient text', () => {
  const state = 'PIPELINE_STATE_FAILED'
  const output = vertexFailure(
    { message: 'No permission to access Artifact Registry patient ABC?token=foo' },
    state,
  )
  assert.match(output, /custom code service agents/)
  assert.doesNotMatch(output, /patient|foo/)
  assert.match(vertexFailure({ code: 8 }, state), /quota/)
  assert.match(vertexFailure({ code: 4 }, state), /deadline/)
  assert.doesNotMatch(vertexFailure({ message: 'untrusted' }, state), /untrusted/)
})

import { bucketOwners } from '../../server/workbench/config'
import type { Dataset, Settings } from '../../src/corporate'
test('one owner per bucket including shared auxiliary buckets and separate publisher', () => {
  const d = {
    inputManifest: 'gs://published/release.json#18446744073709551612',
    dataProject: 'curation',
  } as Dataset
  const s = {
    artifactRoot: 'gs://models/runs',
    artifactProject: 'ml',
    pipelineRoot: 'gs://shared/work',
    pipelineProject: 'other',
    configRoot: 'gs://shared/config',
    configProject: 'other',
    evaluationRoot: 'gs://models/performance',
  } as Settings
  assert.deepEqual(
    [...bucketOwners(s, d)],
    [
      ['models', 'ml'],
      ['shared', 'other'],
      ['published', 'curation'],
    ],
  )
  assert.throws(() => bucketOwners({ ...s, configProject: 'different' }, d), /Conflicting owning projects/)
  assert.throws(() => bucketOwners({ ...s, configProject: undefined }, d), /owning project/)
  assert.throws(() => bucketOwners({ ...s, evaluationProject: 'other' }, d), /Conflicting owning projects/)
  assert.throws(
    () => bucketOwners({ ...s, evaluationRoot: 'gs://published/scores', evaluationProject: 'curation' }, d),
    /separate publisher/,
  )
})

test('active summaries distinguish provisioning from fitting, rendering and cancellation deadlines', async () => {
  const {activeLabel, cancellationDeadline}=await import('../../src/workbench/execution')
  const run = { ...r, startedAt:'2026-12-14T01:00:00Z', resolved:{ ...r.resolved, settings:{timeoutSeconds:1800} },
    steps:[{role:'trainer', state:'RUNNING', computeState:'JOB_STATE_PENDING'},
      {role:'renderer', state:'PENDING'}] } as unknown as import('../../src/corporate').Run
  assert.equal(cancellationDeadline(run),'2026-12-14T01:30:00.000Z')
  assert.equal(activeLabel(run),'Waiting for compute')
  run.steps![0].computeState='JOB_STATE_RUNNING'
  assert.equal(activeLabel(run),'Training')
  run.steps![0].state='SUCCEEDED'
  assert.equal(activeLabel(run),'Training complete')
  run.steps![1].state='RUNNING'
  run.steps![1].computeState='JOB_STATE_RUNNING'
  assert.equal(activeLabel(run),'Rendering card')
})
