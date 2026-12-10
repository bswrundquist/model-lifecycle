import { registerTrainingFixture } from './training-fixture'
import { activeBinding } from '../src/domain/bindings'
import { proofFor } from './evidence-fixture'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { devConnection, discover, evaluationFailure } from '../server/vertex'
import { challengerExample, submitChallenger } from '../src/domain/releases'
import { makeSeed } from '../src/domain/seed'
import { advance, retryJob } from '../src/domain/engine'

const config = devConnection
const name = 'projects/100000000000/locations/us-central1/pipelineJobs/this-run'
const uri = config.root + 'this-run/outputs/challenger'
const db = makeSeed()
const report = { ...challengerExample(db, db.projects[0]), pipeline_run_ref: name }
const json = (v: unknown) => Response.json(v)
const sha = (s: string) => createHash('sha256').update(s).digest('hex')

function reader(opts = { uri, bytes: JSON.stringify(report), digest: sha(JSON.stringify(report)) }) {
  const calls: URL[] = []
  const job = { name, labels: { ml_project: config.modelProject }, serviceAccount: config.runner }
  async function read(url: URL) {
    calls.push(new URL(url))
    if (url.pathname.endsWith('/pipelineJobs')) {
      assert.equal(url.searchParams.get('filter'), 'labels.ml_project = "hospitalization-30d"')
      return url.searchParams.has('pageToken')
        ? json({ pipelineJobs: [{ ...job, state: 'PIPELINE_STATE_SUCCEEDED' }] })
        : json({
            pipelineJobs: [
              { ...job, state: 'PIPELINE_STATE_RUNNING' },
              { ...job, state: 'PIPELINE_STATE_SUCCEEDED', serviceAccount: 'another-runner' },
            ],
            nextPageToken: 'p2',
          })
    }
    if (url.hostname.endsWith('aiplatform.googleapis.com'))
      return json({
        name,
        jobDetail: {
          taskDetails: [
            {
              outputs: {
                challenger: { artifacts: [{ uri: opts.uri, metadata: { sha256: opts.digest } }] },
              },
            },
          ],
        },
      })
    if (url.searchParams.get('alt') === 'media') {
      assert.equal(url.searchParams.get('generation'), '93')
      assert.equal(url.searchParams.get('ifGenerationMatch'), '93')
      return new Response(opts.bytes)
    }
    return json({ size: String(Buffer.byteLength(opts.bytes)), generation: '93' })
  }
  return { calls, read }
}

test('a labeled, successful Vertex run registers its verified output once and never receives demo scores', async () => {
  const { calls, read } = reader()
  const feed = await discover(config, read)
  assert.deepEqual(
    feed.runs.map((r) => r.state),
    ['RUNNING', 'SUCCEEDED'],
  )
  assert.equal(calls.length, 5)
  const item = feed.runs[1]
  assert.deepEqual(item.report, report)
  assert.equal(item.source?.generation, '93')
  const db = makeSeed(),
    p = db.projects[0],
    previous = p.championId,
    at = Date.now()
  // Use the local holdout to exercise the live-scoring guard with fully compatible training lineage.
  const local = challengerExample(db, p)
  const payload = { ...report, training_data: local.training_data }
  const m = submitChallenger(db, p.id, payload, at, item.source)
  assert.equal(submitChallenger(db, p.id, payload, at + 1, item.source).id, m.id)
  assert.throws(
    () => submitChallenger(db, p.id, payload, at + 2, { ...item.source!, generation: '99' }),
    /has changed/,
  )
  advance(db, at + 60000)
  assert.equal(p.championId, previous)
  assert.equal(m.fixtureScore, undefined)
  const job = db.jobs.find((j) => j.modelId === m.id)!
  assert.equal(job.state, 'blocked')
  assert.match(job.reason, /measured/)
  assert.throws(() => retryJob(db, job.id), /measured/)
  assert.equal(job.score, undefined)
})

test('invalid or out-of-scope Vertex outputs remain inspectable without ingestion', async () => {
  const wrongRun = JSON.stringify({ ...report, pipeline_run_ref: name + '-other' })
  for (const [opts, expected] of [
    [{ uri, bytes: wrongRun, digest: sha(wrongRun) }, /same Vertex/],
    [{ uri, bytes: wrongRun, digest: sha('different') }, /digest/],
    [{ uri: 'gs://unrelated/secret', bytes: wrongRun, digest: sha(wrongRun) }, /pipeline root/],
  ] as const) {
    const { calls, read } = reader(opts)
    const run = (await discover(config, read)).runs[1]
    assert.equal(run.report, undefined)
    assert.match(run.error!, expected)
    if (opts.uri !== uri) assert.equal(calls.length, 3)
  }
})

test('a measured score is bound to the exact model, published population and policy', async () => {
  const { makeFreshWorkspace } = await import('../src/domain/seed')
  const { recordHeldOutResult } = await import('../src/domain/engine')
  const { validateReceipt } = await import('../src/domain/published')
  const { readFileSync } = await import('node:fs')
  const state = makeFreshWorkspace(), project = state.projects[0]
  const published = validateReceipt(JSON.parse(readFileSync('public/datasets/patient-observations.json', 'utf8')), project)
  registerTrainingFixture(state, project, published)
  const first = challengerExample(state, project)
  const training = first.training_data!
  const source = { run: first.pipeline_run_ref, uri, generation: '1', sha256: '2'.repeat(64) }
  const candidate = submitChallenger(state, project.id, first, 100, source)
  const job = state.jobs.find(j => j.modelId === candidate.id)!
  const result = { proof:proofFor(first),modelVersion: first.model_version_id, datasetId: training.dataset_version_id, splitId: training.split_version_id,
    metric: 'roc_auc', scoringId: 'scoring-v1', rows: 1340, score: 0.65 }
  for (const wrong of [{ rows: 1339 }, { score: NaN }, { splitId: 'other' }, { modelVersion: 'other' }, { metric: 'rmse' }])
    assert.throws(() => recordHeldOutResult(state, job.id, { ...result, ...wrong }), /measurement/)
  recordHeldOutResult(state, job.id, result, 110)
  recordHeldOutResult(state, job.id, result, 120)
  assert.equal(project.championId, candidate.id)
  assert.equal(state.decisions.length, 1)
  assert.throws(() => recordHeldOutResult(state, job.id, { ...result, score: 0.1 }), /different score/)
})

test('qualification and exploration children are routed away from automatic challenger ingestion', async () => {
  const base = {state:'PIPELINE_STATE_SUCCEEDED',serviceAccount:config.runner}
  const jobs = ['qualification','trial'].map(purpose => ({...base,name:name+'-'+purpose,labels:{ml_project:config.modelProject,ml_purpose:purpose}}))
  const feed = await discover(config, async url => {
    assert.ok(url.pathname.endsWith('/pipelineJobs'))
    return json({pipelineJobs:jobs})
  })
  assert.deepEqual(feed.runs,[])
})

test('held-out scoring failures identify the required evaluator and keep the submitted command out of the UI', () => {
  const binding = activeBinding('dev')
  const failure = Object.assign(new Error('command line with full model report'), {
    stderr: 'google.auth.exceptions.RefreshError: Permission iam.serviceAccounts.getAccessToken denied',
  })
  const error = evaluationFailure(failure, binding)
  assert.equal(error.status, 403)
  assert.ok(error.message.includes(binding.evaluator!))
  assert.ok(!error.message.includes('full model report'))
  assert.equal(evaluationFailure(new Error('command line with full model report'), binding).status, 502)
})

test('the training results feed waits for a verified receipt and then exposes the ingested metrics', async () => {
  const binding = activeBinding('dev')
  const run = 'projects/' + binding.number + '/locations/' + binding.region + '/pipelineJobs/ingested'
  const outputUri = config.root + 'ingested/challenger'
  const training = report.training_data!
  const challenger = { ...report, pipeline_run_ref: run }
  const encoded = JSON.stringify(challenger)
  const source = { uri: outputUri, generation: '93', sha256: sha(encoded) }
  const digest = sha('result envelope')
  const job = {
    name: run,
    state: 'PIPELINE_STATE_SUCCEEDED',
    serviceAccount: config.runner,
    labels: { ml_project: config.modelProject, ml_binding: binding.revision },
    jobDetail: { taskDetails: [{ outputs: { challenger: { artifacts: [{
      uri: outputUri,
      metadata: { sha256: source.sha256, training_result_sha256: digest },
    }] } } }] },
  }
  let resultDigest: string | undefined
  const read = async (url: URL): Promise<Response> => {
    if (url.pathname.endsWith('/pipelineJobs')) return json({ pipelineJobs: [job] })
    if (url.hostname.endsWith('aiplatform.googleapis.com')) return json(job)
    if (url.pathname.includes('-training-results/')) {
      assert.match(decodeURIComponent(url.pathname), /verified-training-results\/v1\/ingested.json$/)
      if (!resultDigest) return new Response(null, { status: 404 })
      return json({
        schema_version: '1.0',
        run,
        launchFingerprint: '',
        report: challenger,
        event: { sha256: resultDigest },
        source,
        training_metrics: { rows: 30, positives: 9 },
        validation: {
          metric: 'roc_auc',
          scorer: 'scoring-v1',
          score: 0.81,
          dataset: training.dataset_version_id,
          split: training.split_version_id,
          target: training.target,
          population: sha('population'),
          rows: 10,
          patients: 7,
          positives: 2,
          bundle: {
            uri: challenger.artifacts.manifest_uri,
            generation: challenger.artifacts.manifest_generation,
            sha256: sha('manifest'),
          },
        },
      })
    }
    assert.equal(url.searchParams.get('generation'), source.generation)
    if (url.searchParams.get('alt') === 'media') return new Response(encoded)
    return json({ generation: source.generation, size: String(Buffer.byteLength(encoded)) })
  }

  const pending = (await discover(config, read)).runs[0]
  assert.equal(pending.state, 'INGESTING')
  assert.equal(pending.report, undefined)
  resultDigest = sha('unrelated result')
  const rejected = (await discover(config, read)).runs[0]
  assert.match(rejected.error!, /differs from the Vertex run/)
  assert.equal(rejected.report, undefined)
  resultDigest = digest
  const complete = (await discover(config, read)).runs[0]
  assert.equal(complete.state, 'SUCCEEDED')
  assert.deepEqual(complete.report, challenger)
  assert.equal(complete.validation?.score, 0.81)
  assert.deepEqual(complete.trainingMetrics, { rows: 30, positives: 9 })
})
