import assert from 'node:assert/strict'
import test from 'node:test'
import type { Resolved, Run } from '../../src/corporate'
import { runtimeAdvice } from '../../server/workbench/runtimeHistory'
import { executionManifest } from '../../src/wbExport'

const request = {
  model: { id: 'admission' },
  profile: { id: 'dev' },
  settings: {
    region: 'us-central1',
    project: 'test',
    runner: 'training',
    budget: 3,
    cpu: 2,
    memory: 8,
    featureSet: 'all',
    timeoutSeconds: 100,
    costCenter: 'other',
  },
  template: { cache: false, sha256: 'template' },
  configSha256: 'config',
  dataset: { manifestSha256: 'manifest', fingerprint: 'cohort' },
  split: { id: 'assignment' },
  pipeline: { commit: 'pinned', entryPoint: 'simple_classification', adapter: 'healthpipe-v1' },
} as unknown as Resolved

function run(durationMs: number, id = 'run-' + durationMs) {
  return {
    id,
    model: 'admission',
    environment: 'dev',
    createdAt: new Date(0).toISOString(),
    startedAt: new Date(100000).toISOString(),
    finishedAt: new Date(100000 + durationMs).toISOString(),
    execution: 'succeeded',
    ingestion: 'verified',
    resolved: structuredClone(request),
  } as unknown as Run
}

test('the median is based on actual execution time, including both middle observations', () => {
  const records = [run(122000), run(10000), run(71000), run(90000)]
  const before = structuredClone(request)
  const advice = runtimeAdvice(request, records)
  assert.equal(advice.runtimeHistory?.medianMs, 80500)
  assert.equal(advice.runtimeHistory?.suggestedTimeoutSeconds, 121)
  assert.equal(advice.runtimeHistory?.recordsChecked, 4)
  assert.match(advice.recommendation!, /4 matching runs/)
  assert.deepEqual(
    advice.runtimeHistory?.samples.map((s) => s.durationMs),
    [122000, 90000, 71000, 10000],
  )
  assert.deepEqual(request, before)
  assert.equal(runtimeAdvice(request, [run(80000)]).runtimeHistory?.suggestedTimeoutSeconds, undefined)
  assert.equal(runtimeAdvice(request, [run(80001)]).runtimeHistory?.suggestedTimeoutSeconds, 121)
  assert.equal(runtimeAdvice(request, [run(80002), run(60001)]).runtimeHistory?.medianMs, 70001.5)
  const snapshot = { ...run(91000), ...advice }
  assert.deepEqual(executionManifest(request, snapshot).runtimeHistory, advice.runtimeHistory)
})

test('reject stale or incomparable evidence and bad clocks without suppressing a matching run', () => {
  const alterations: ((r: Run) => void)[] = [
    (r) => (r.execution = 'failed'),
    (r) => (r.ingestion = 'failed'),
    (r) => (r.model = 'other'),
    (r) => (r.environment = 'other'),
    (r) => (r.startedAt = 'invalid'),
    (r) => (r.finishedAt = undefined),
    (r) => (r.finishedAt = r.createdAt),
    (r) => (r.finishedAt = r.startedAt),
    (r) => (r.resolved.settings.region = 'other'),
    (r) => (r.resolved.settings.project = 'other'),
    (r) => (r.resolved.settings.runner = 'other'),
    (r) => (r.resolved.settings.budget = 4),
    (r) => (r.resolved.settings.cpu = 8),
    (r) => (r.resolved.settings.memory = 16),
    (r) => (r.resolved.settings.featureSet = 'partial'),
    (r) => (r.resolved.settings.network = 'other'),
    (r) => (r.resolved.settings.encryptionKey = 'other'),
    (r) => (r.resolved.template.cache = true),
    (r) => (r.resolved.template.sha256 = 'other'),
    (r) => (r.resolved.configSha256 = 'other'),
    (r) => (r.resolved.split.id = 'other'),
    (r) => (r.resolved.pipeline.adapter = 'legacy-v1'),
    (r) => (r.resolved.pipeline.commit = 'other'),
    (r) => (r.resolved.pipeline.entryPoint = 'other'),
    (r) => (r.resolved.dataset.manifestSha256 = 'other'),
    (r) => (r.resolved.dataset.fingerprint = 'other'),
  ]
  const excluded = alterations.map((edit, i) => {
    const sample = run(90000, 'run-excluded-' + i)
    edit(sample)
    return sample
  })
  assert.deepEqual(runtimeAdvice(request, excluded), {})
  const sample = run(24000)
  sample.resolved.settings.costCenter = 'previous'
  sample.resolved.settings.timeoutSeconds = 1200
  const { recommendation, runtimeHistory } = runtimeAdvice(request, [sample, ...excluded])
  assert.match(recommendation!, /^One matching run took 24 s\./)
  assert.deepEqual(
    runtimeHistory?.samples.map((i) => i.runId),
    [sample.id],
  )
  assert.equal(runtimeHistory?.suggestedTimeoutSeconds, undefined)
})

test('runtime suggestions are bounded, ordered and never exceed the worker maximum', () => {
  const records = Array.from({ length: 16 }, (_, index) => run(2000 * index + 1000))
  const advice = runtimeAdvice(request, records)
  assert.equal(advice.runtimeHistory?.samples.length, 12)
  assert.deepEqual(advice, runtimeAdvice(request, records.reverse()))
  assert.equal(advice.runtimeHistory?.samples.at(-1)?.durationMs, 9000)
  const long = run(80000000)
  assert.equal(runtimeAdvice(request, [long]).runtimeHistory?.suggestedTimeoutSeconds, 86400)
  const max = structuredClone(request)
  max.settings.timeoutSeconds = 86400
  assert.equal(runtimeAdvice(max, [long]).runtimeHistory?.suggestedTimeoutSeconds, undefined)
  assert.match(runtimeAdvice(max, [long]).recommendation!, /maximum/)
})
