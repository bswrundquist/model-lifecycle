// Real, opt-in acceptance against the dedicated GCP synthetic Dev route.
// Store only run IDs and permitted summaries. Never persist session tokens.
import { once } from 'node:events'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { connectDesktop } from './desktop.ts'
import { loopback } from '../server/workbench/desktop.ts'
import { href } from '../src/workbench/navigation.ts'

const [mode, model, output, retry] = process.argv.slice(2)
const tasks = { admission: 'binary', state: 'multiclass', utilization: 'regression' }
const challenge = mode === 'challenge'
assert.ok(
  Object.hasOwn(tasks, model) && ['review', 'submit', 'observe', 'challenge'].includes(mode) && output,
  'Usage: node --import tsx workbench/verify-dev.mjs review|submit|observe|challenge admission|state|utilization /path/to/evidence',
)
if (challenge) assert.ok(model === 'admission' && !retry)
const port = Number(process.env.WB_CHECK_PORT || 4382)
const origin = loopback(port)
const dir = resolve(output)
await mkdir(dir, { recursive: true, mode: 0o700 })
const record = join(dir, model + '.json')
const scope = { model, environment: 'dev' }
const { server, launch } = await connectDesktop(port)
server.listen(port, '127.0.0.1')
await once(server, 'listening')
let browser
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 1366, height: 800 } })
  const start = page.waitForResponse((r) => r.url() === origin + '/api/wb/state')
  await page.goto(launch)
  const state = await (await start).json()
  assert.equal(state.mode, 'cloud')
  assert.equal(state.catalog.project, 'foundation-main-42jk')
  assert.equal(state.catalog.dataset, 'lifecycle')
  const dataset = state.datasets.find((d) => d.id === model + '--dev')
  const assertInputs = (d) => {
    assert.equal(d.sensitivity, 'synthetic')
    assert.equal(d.model, model)
    assert.equal(d.environment, 'dev')
    assert.equal(d.task, tasks[model])
    assert.equal(d.dataProject, 'ml-lifecycle-dev')
    assert.equal(d.rows, 3598)
    assert.match(
      d.inputManifest,
      new RegExp(
        '^gs://ml-lifecycle-dev-wb-synthetic/approved/synthetic/dev/' + tasks[model] + '\\.json#\\d+$',
      ),
    )
  }
  assertInputs(dataset)
  const available = state.runs.filter(
    (run) =>
      run.model === model &&
      run.environment === 'dev' &&
      !['failed', 'cancelled', 'rejected'].includes(run.execution),
  )
  const previous = available[0]
  if (challenge) {
    assert.equal(available.length, 1, 'Only one challenger is permitted in this acceptance check.')
    assertInputs(previous.resolved.dataset)
    assert.ok(
      previous.handoff && previous.accepted?.revision === 1 && previous.resolved.settings.budget === 3,
    )
    assert.ok(
      state.champions.some(
        (c) => c.model === model && c.environment === 'dev' && c.runId === previous.id && c.revision === 1,
      ),
    )
  }
  let id
  if (mode !== 'observe') {
    if (retry) {
      const prior = state.runs.find((r) => r.id === retry && r.model === model && r.environment === 'dev')
      assert.ok(prior && ['failed', 'cancelled'].includes(prior.execution) && !prior.request.sourceRunId)
      assertInputs(prior.resolved.dataset)
      await page.goto(origin + '/' + href('run', { ...scope, id: retry }))
      await page.getByRole('link', { name: 'Retry training', exact: true }).click()
    } else await page.goto(origin + '/' + href('train', { ...scope, dataset: dataset.id }))
    if (challenge) await page.getByRole('spinbutton', { name: /Trial budget/ }).fill('2')
    const review = page.waitForResponse((r) => r.url() === origin + '/api/wb/preflight', { timeout: 185000 })
    await page.getByRole('button', { name: 'Review training', exact: true }).click()
    const res = await review
    const result = await res.json()
    const r = result.resolved
    assert.equal(result.ready, true, JSON.stringify(result.checks ?? res.status()))
    assert.equal(result.request.retryOf, retry)
    id = result.runId
    assertInputs(r.dataset)
    assert.equal(r.dataset.manifestSha256, dataset.manifestSha256)
    assert.equal(r.model.id, model)
    assert.equal(r.binding.environment, 'dev')
    assert.equal(r.settings.region, 'us-central1')
    assert.equal(r.settings.project, 'ml-lifecycle-dev')
    assert.equal(r.settings.runner, 'lifecycle-dev-runner@ml-lifecycle-dev.iam.gserviceaccount.com')
    assert.equal(r.settings.costCenter, 'synthetic')
    assert.ok(
      r.settings.cpu <= 2 &&
        r.settings.memory <= 8 &&
        r.settings.budget <= 3 &&
        r.settings.concurrency <= 2 &&
        r.settings.timeoutSeconds <= 1800,
    )
    assert.equal(r.pipeline.commit, '76f37e5fb6725a35c55026b2843d281ff7ea704d')
    assert.equal(r.template.cache, false)
    assert.equal(r.config.search.budget, r.settings.budget)
    assert.equal(r.pipeline.adapter, 'healthpipe-v1')
    for (const path of [
      r.settings.pipelineRoot,
      r.settings.artifactRoot,
      r.settings.configRoot,
      r.settings.evaluationRoot,
    ])
      assert.ok(path.startsWith('gs://ml-lifecycle-dev-wb-artifacts/'))
    assert.equal(r.archiveUri, 'gs://ml-lifecycle-dev-wb-artifacts/archives/' + model + '/dev/runs/' + id)
    console.log('Verified', id, r.pipeline.entryPoint, r.settings.project, r.settings.budget, 'trials')
    if (mode === 'submit' || challenge) {
      if (challenge) {
        assert.equal(r.settings.budget, 2)
        assert.equal(r.origins.budget, 'request')
        assert.equal(r.dataset.manifestSha256, previous.resolved.dataset.manifestSha256)
        assert.equal(r.template.sha256, previous.resolved.template.sha256)
        assert.notEqual(r.job, previous.resolved.job)
      } else
        assert.equal(
          available.length,
          0,
          'Use observe for a prior run. This smoke check refuses another initial fit.',
        )
      // Recording first prevents a rerun of this command from creating a second fit after a lost response.
      await writeFile(record, JSON.stringify({ ...scope, id, job: r.job, hash: r.hash }), {
        flag: 'wx',
        mode: 0o600,
      })
      // The API processes the real request. Drop its acknowledgement at the test
      // browser and exercise recovery without manufacturing a second operation.
      const url = origin + '/api/wb/command'
      let request
      const ack = challenge
        ? new Promise((resolve, reject) =>
            page
              .route(
                url,
                async (route) => {
                  try {
                    request = route.request().postDataJSON()
                    const result = await route.fetch({ timeout: 90000, maxRetries: 0 })
                    await route.abort('connectionreset')
                    resolve(result)
                  } catch (e) {
                    reject(e)
                  }
                },
                { times: 1 },
              )
              .catch(reject),
          )
        : page.waitForResponse((r) => r.url() === url, { timeout: 90000 })
      await page
        .getByRole('button', { name: retry ? 'Retry training' : 'Start training', exact: true })
        .click()
      const accepted = await ack
      const run = await accepted.json()
      assert.equal(accepted.status(), 200, run.error)
      assert.equal(run.id, id)
      assert.equal(run.resolved.hash, r.hash)
      assert.equal(run.model, model)
      assert.equal(run.environment, 'dev')
      assert.equal(run.request.retryOf, retry)
      console.log('Accepted', run.operationId, run.execution)
      if (challenge) {
        const resume = page.locator('a[href*="' + id + '"]')
        await resume.first().waitFor()
        assert.equal(await page.getByRole('button', { name: 'Start training' }).count(), 0)
        assert.equal(request.runId, id)
        assert.equal(request.hash, r.hash)
        const replay = await page.evaluate(
          async ({ url, request }) => {
            const send = async (body) => {
              const reply = await fetch(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
              })
              const { operationId } = await reply.json()
              return [reply.status, operationId]
            }
            const duplicate = await send(request)
            const conflict = await send({ ...request, hash: '0'.repeat(64) })
            return { duplicate, conflict: conflict[0] }
          },
          { url, request },
        )
        assert.deepEqual(replay.duplicate, [200, run.operationId])
        assert.equal(replay.conflict, 409)
        await writeFile(
          join(dir, model + '-replay.json'),
          JSON.stringify({ id, ...replay, lostAckRecovered: true }),
          { mode: 0o600 },
        )
        await resume.first().click()
        console.log(
          'Dropped acknowledgement recovered. Replay returned the same operation and changed content returned 409.',
        )
      }
      await page.waitForURL('**/*' + id + '*')
      await page.reload()
    }
  } else {
    const existing = JSON.parse(await readFile(record, 'utf8'))
    id = existing.id
    assert.ok(
      state.runs.some(
        (r) =>
          r.id === id && r.resolved.hash === existing.hash && r.model === model && r.environment === 'dev',
      ),
    )
    await page.goto(origin + '/' + href('run', { ...scope, id }))
  }
  if (mode !== 'review') {
    let previous = ''
    const deadline = Date.now() + 2200000
    for (;;) {
      assert.ok(Date.now() < deadline, 'Observation time limit reached. Use observe to resume.')
      const shot = await page.evaluate(async (id) => {
        const res = await fetch('/api/wb/state')
        if (!res.ok) return { http: res.status }
        const state = await res.json()
        const r = state.runs.find((r) => r.id === id)
        if (!r) return { missing: true }
        return {
          id: r.id,
          job: r.jobState,
          execution: r.execution,
          ingestion: r.ingestion,
          evaluation: r.evaluation,
          card: r.card,
          status: r.timeline.at(-1)?.message,
          error: r.error,
          verified: r.receipt?.parity,
          cardSha256: r.receipt?.card?.sha256,
          modelVersion: r.receipt?.selectedModel.id,
          artifacts: r.receipt?.artifacts?.length,
          score: r.decision?.comparisons?.[0]?.candidate,
          metric: r.decision?.policy?.metric,
          incumbent: r.decision?.incumbentRevision,
          settled: !state.sync.pending && !state.sync.quarantined,
        }
      }, id)
      if (JSON.stringify(shot) !== previous) console.log(new Date().toISOString(), JSON.stringify(shot))
      previous = JSON.stringify(shot)
      assert.ok(
        !shot.http &&
          !shot.missing &&
          !shot.error &&
          !['rejected', 'failed', 'cancelled'].includes(shot.execution),
        'Check the recorded job before recovery.',
      )
      if (
        shot.execution === 'succeeded' &&
        shot.ingestion === 'verified' &&
        ['eligible', 'ineligible'].includes(shot.evaluation) &&
        shot.settled
      ) {
        assert.ok(shot.verified && shot.card === 'verified' && shot.cardSha256 && shot.modelVersion)
        await writeFile(join(dir, model + '-verified.json'), previous, { mode: 0o600 })
        break
      }
      await page.waitForTimeout(15000)
    }
  }
} finally {
  await browser?.close()
  server.close()
  server.closeAllConnections()
}
