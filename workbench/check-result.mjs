// Inspect a pinned synthetic run without training, accepting or issuing a handoff.
// The optional select mode remains limited to the original Dev harness.
// Selecting is an explicit first-champion check for deployments without human gates.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { connectDesktop } from './desktop.ts'
import { loopback } from '../server/workbench/desktop.ts'
import { contracts } from '../server/workbench/schemas.ts'
import { href } from '../src/workbench/navigation.ts'

const [mode, model, source, requestedId] = process.argv.slice(2)
const recorded = source === '--recorded'
const dir = recorded ? process.env.WB_QUALITY_SCREENSHOTS : source
assert.ok(
  ['inspect', 'select'].includes(mode) &&
    ['admission', 'state', 'utilization'].includes(model) &&
    (recorded ? mode === 'inspect' && requestedId : dir && !requestedId),
  'Use inspect <model> --recorded <run-id> or inspect|select <model> <private-directory-from-verify-dev>.',
)
if (recorded && dir) await mkdir(dir, { recursive: true, mode: 0o700 })
const ledger = recorded
  ? JSON.parse(
      await readFile(new URL('../docs/workbench/evidence/quality-gcp.json', import.meta.url), 'utf8'),
    )
  : null
const historical = ledger?.runs.find((r) => r.model === model && r.id === requestedId)
const managed =
  recorded && !historical
    ? JSON.parse(
        await readFile(new URL('../docs/workbench/evidence/ready-managed.json', import.meta.url), 'utf8'),
      ).runs.find((r) => r.model === model && r.id === requestedId)
    : undefined
const pin = historical ?? managed
const environment = managed?.environment ?? 'dev'
assert.ok(['dev', 'qa', 'prod'].includes(environment) && (!managed || mode === 'inspect'))
if (recorded) assert.ok(pin, 'Choose a recorded synthetic run for the specified model.')
const load = async (name) => JSON.parse(await readFile(join(dir, model + name + '.json'), 'utf8'))
const record = pin ? { id: pin.id, job: pin.job, hash: pin.configurationHash } : await load('')
const previous = pin
  ? { id: pin.id, modelVersion: pin.modelVersion, cardSha256: pin.card.sha256 }
  : await load('-verified')
const port = Number(process.env.WB_CHECK_PORT || 4386)
const origin = loopback(port)
const api = origin + '/api/wb/'
const { server, launch } = await connectDesktop(port)
server.listen(port, '127.0.0.1')
await once(server, 'listening')
let browser
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
const button = (page, name) => page.getByRole('button', { name, exact: true })
const verifySchema = (name, value) => {
  const checked = contracts[name].safeParse(value)
  if (!checked.success)
    throw Error(
      name +
        ' rejected at ' +
        checked.error.issues
          .slice(0, 5)
          .map((i) => i.path.join('.') + ' ' + i.code)
          .join(', '),
    )
}
async function downloadBytes(page, control) {
  const file = page.waitForEvent('download')
  await control.click()
  const download = await file
  const bytes = await readFile(await download.path())
  await download.delete()
  return { bytes, filename: download.suggestedFilename() }
}
async function jsonDownload(page, summary, kind) {
  const details = page.locator('details.wb-json').filter({ has: page.getByText(summary, { exact: true }) })
  if (!(await details.evaluate((el) => el.open))) await details.locator('summary').click()
  const { bytes, filename } = await downloadBytes(page, button(details, 'Download JSON'))
  assert.equal(filename, [model, environment, kind, record.id, 'v1.json'].join('-'))
  assert.ok(
    !/X-Goog-Signature|Bearer\s+\S+|BEGIN PRIVATE KEY|access_token=|GoogleAccessId=/i.test(
      bytes.toString('utf8'),
    ),
  )
  const result = JSON.parse(bytes)
  verifySchema(kind === 'handoff' ? kind : 'export', result)
  return result
}
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 1366, height: 800 } })
  const errors = []
  if (mode === 'inspect')
    await page.route('**/api/wb/**', (route) => {
      const req = route.request()
      if (
        req.method() === 'GET' ||
        req.method() === 'HEAD' ||
        (req.method() === 'POST' && [api + 'verify', api + 'export'].includes(req.url()))
      )
        return route.continue()
      errors.push('Unexpected write from result inspection')
      return route.abort()
    })
  page.on('pageerror', (e) => errors.push(e.name))
  const start = page.waitForResponse((r) => r.url() === api + 'state')
  await page.goto(launch)
  const state = await (await start).json()
  assert.equal(state.mode, 'cloud')
  assert.equal(state.catalog.project, 'foundation-main-42jk')
  assert.equal(state.catalog.dataset, 'lifecycle')
  assert.equal(state.sync.quarantined, 0)
  const run = state.runs.find((r) => r.id === record.id)
  assert.ok(run && run.id === previous.id && run.model === model && run.environment === environment)
  const { resolved: r, receipt, decision } = run
  assert.equal(r.dataset.sensitivity, 'synthetic')
  assert.equal(r.dataset.id, model + '--' + environment)
  const storage = 'gs://ml-lifecycle-dev-wb-' + (environment === 'dev' ? '' : environment + '-')
  assert.ok(r.dataset.inputManifest.startsWith(storage + 'synthetic/approved/synthetic/' + environment + '/'))
  assert.equal(r.settings.project, 'ml-lifecycle-dev')
  assert.equal(r.hash, record.hash)
  assert.equal(r.job, record.job)
  assert.equal(run.execution, 'succeeded')
  assert.equal(run.ingestion, 'verified')
  assert.equal(run.card, 'verified')
  assert.equal(receipt.parity, true)
  assert.equal(receipt.selectedModel.id, previous.modelVersion)
  assert.equal(receipt.card.sha256, previous.cardSha256)
  if (pin) {
    assert.equal(receipt.card.generation, pin.card.generation)
    assert.equal(r.configSha256, managed ? receipt.configSha256 : pin.training.configSha256)
    assert.equal(r.template.sha256, managed ? managed.template : pin.pipeline.hash)
    assert.equal(r.dataset.fingerprint, managed ? managed.fingerprint : pin.data.fingerprint)
    assert.equal(receipt.metrics[pin.metric], pin.score)
    if (managed) {
      assert.equal(managed.decisionHash, decision.hash)
      assert.equal(managed.basisId, receipt.basis.id)
      assert.equal(managed.config, receipt.configUri)
      assert.equal(managed.card.uri, receipt.card.uri)
      assert.equal(managed.manifest, r.dataset.inputManifest)
      assert.equal(managed.source, run.request.sourceRunId)
    }
  }
  verifySchema('resolved', r)
  verifySchema('receipt', receipt)
  verifySchema('decision', decision)
  const { id } = run
  const scope = { model, environment, id }
  await page.goto(origin + '/' + href('run', scope))
  await page.locator('.wb-performance').waitFor()
  const report = {
    model,
    id,
    task: r.model.task,
    metric: decision.policy.metric,
    score: decision.comparisons[0].candidate,
    eligible: decision.eligible,
    incumbent: decision.incumbentRevision,
    rows: receipt.basis.rows,
    artifactCount: receipt.artifacts.length,
    parity: receipt.parity,
    modelVersion: receipt.selectedModel.id,
    card: { generation: receipt.card.generation, sha256: receipt.card.sha256, size: receipt.card.size },
  }
  console.log('Validated schemas, fit and decision', model, run.evaluation, report.metric, report.score)
  const dialog = page.getByRole('dialog')
  if (mode === 'inspect') {
    const card = page.locator('.wb-card')
    const preview = page.waitForResponse(
      (r) => r.url().startsWith(api + 'artifact/') && r.request().method() === 'GET',
    )
    await button(card, 'Open model card').click()
    const response = await preview
    assert.equal(response.status(), 200)
    const csp = response.headers()['content-security-policy']
    for (const rule of [
      "default-src 'none'",
      'sandbox',
      "script-src 'none'",
      "form-action 'none'",
      "connect-src 'none'",
    ])
      assert.ok(csp.includes(rule))
    assert.equal(await page.locator('iframe.wb-report').getAttribute('sandbox'), '')
    const frame = page.frameLocator('iframe.wb-report')
    await frame.locator('body').waitFor()
    assert.ok((await frame.locator('body').innerText()).length > 250)
    assert.equal(
      await frame.locator('script,form,button,iframe,object,embed,base,meta[http-equiv="refresh"]').count(),
      0,
    )
    if (dir && process.env.WB_RESULT_SCREENSHOTS)
      await page.screenshot({ path: join(dir, model + '-viewer.png') })
    const { bytes } = await downloadBytes(page, dialog.getByRole('link', { name: 'Download HTML' }))
    assert.equal(bytes.length, receipt.card.size)
    assert.equal(digest(bytes), receipt.card.sha256)
    const uri = response.url()
    const visitor = await browser.newContext()
    assert.equal((await visitor.request.get(uri)).status(), 401)
    await visitor.close()
    assert.equal(
      await page.evaluate(async (u) => (await fetch(u.replace(/\/\d+$/, '/999999'))).status, uri),
      404,
    )
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    const execution = await jsonDownload(page, 'Execution manifest', 'execution')
    assert.equal(execution.value.hash, r.hash)
    assert.equal(execution.value.jobState, run.jobState)
    const downloaded = await jsonDownload(page, 'Immutable configuration', 'resolved')
    verifySchema('resolved', downloaded.value)
    assert.deepEqual(downloaded.value, r)
    const comparison = await jsonDownload(page, 'Decision evidence and rules', 'comparison')
    const runtime = await jsonDownload(page, 'Fitted model and runtime descriptor', 'runtime')
    assert.equal(comparison.value.hash, decision.hash)
    assert.equal(runtime.value.selectedModel.id, receipt.selectedModel.id)
    await page.locator('summary').filter({ hasText: 'All final metrics and pipeline baselines' }).click()
    const metrics = await jsonDownload(page, 'Metric results, definitions and uncertainty', 'metrics')
    assert.ok(metrics.value.definitions[report.metric])
    assert.equal(metrics.value.metrics[report.metric], report.score)
    for (const document of [comparison, execution, downloaded, runtime, metrics]) {
      const response = await page.request.get(api + 'exports/' + id + '/' + document.exportType)
      assert.equal(response.status(), 200)
      const equivalent = await response.json()
      verifySchema('export', equivalent)
      assert.deepEqual(equivalent.value, document.value)
    }
    report.apiParity = [comparison, execution, downloaded, runtime, metrics].map((item) => item.exportType)
    report.search = {
      requested: r.settings.budget,
      archived: receipt.config.search.budget,
      optuna: receipt.trials.filter((t) => t.role === 'Optuna').length,
      baselines: receipt.trials.filter((t) => ['comparator', 'untuned baseline'].includes(t.role)).length,
    }
    assert.equal(report.search.requested, report.search.archived)
    assert.equal(report.search.optuna, report.search.archived)
    if (run.decision.incumbentRevision) {
      const champion = decision.comparisons.find((c) => c.kind === 'champion')
      const prior = decision.comparisons.find((c) => c.kind === 'previous')
      const baseline = state.runs.find((row) => row.id === champion.baselineId)
      assert.ok(baseline && champion.comparable && prior.comparable)
      assert.equal(champion.baseline, baseline.receipt.metrics[report.metric])
      assert.notEqual(receipt.selectedModel.id, baseline.receipt.selectedModel.id)
      assert.equal(receipt.basis.id, baseline.receipt.basis.id)
      const budget = managed?.budget ?? 2
      assert.equal(run.resolved.config.search.budget, budget)
      assert.equal(report.search.baselines, 2)
      assert.ok(run.steps.every((t) => t.state === 'SUCCEEDED'))
      const summary = page.locator('summary').filter({ hasText: 'Pipeline trial results' })
      assert.ok((await summary.innerText()).includes(budget + ' search trials · 2 baseline fits'))
      await summary.click()
      assert.equal(await page.locator('.wb-trials tbody tr').count(), budget + 2)
      assert.equal(await page.locator('.wb-compare tbody tr').count(), decision.comparisons.length)
      if (champion.candidate === champion.baseline && decision.policy.margin > 0) {
        assert.equal(champion.outcome, 'tied')
        assert.equal(decision.eligible, false)
      }
      report.comparisons = decision.comparisons.map(
        ({ kind, outcome, baselineId, baseline, improvement }) => ({
          kind,
          outcome,
          baselineId,
          baseline,
          improvement,
        }),
      )
      if (dir && process.env.WB_RESULT_SCREENSHOTS) {
        for (const [width, height] of [
          [1366, 768],
          [390, 844],
        ]) {
          await page.setViewportSize({ width, height })
          await button(page, 'Comparison').click()
          await page.waitForFunction(
            () => document.activeElement === document.querySelector('.wb-performance h2'),
          )
          await page.screenshot({ path: join(dir, 'comparison-' + width + '.png') })
        }
      }
    }
    report.viewer = 'isolated'
    report.downloadVerified = true
    report.unauthenticated = 401
    report.unknownArtifact = 404
    console.log('Preview, original bytes, permissions and JSON downloads verified')
  } else {
    // This path can consume only the exact, already inspected initial synthetic result.
    const inspected = await load('-inspect')
    assert.ok(
      inspected.id === id &&
        inspected.downloadVerified &&
        inspected.modelVersion === receipt.selectedModel.id,
    )
    assert.ok(decision.eligible && run.evaluation === 'eligible' && decision.incumbentRevision === 0)
    assert.ok(
      decision.policy.approvals.length === 0 && r.binding.policy.approvals.length === 0 && !run.pendingGate,
    )
    assert.ok(!state.champions.some((c) => c.model === model && c.environment === 'dev' && c.runId !== id))
    const issue = async (label, action) => {
      await button(page, label).click()
      await dialog.getByText(r.model.name, { exact: true }).waitFor()
      const ack = page.waitForResponse((res) => res.url() === api + 'command')
      await button(dialog, action).click()
      const response = await ack
      assert.equal(response.status(), 200, 'Check the recorded outcome and reconcile before retrying.')
      const stored = await response.json()
      assert.ok(
        stored.id === id &&
          stored.receipt.selectedModel.id === report.modelVersion &&
          stored.accepted.revision === 1,
      )
      await dialog.waitFor({ state: 'hidden' })
    }
    if (!run.accepted) await issue('Accept champion', 'Confirm selection')
    if (!run.handoff) await issue('Create handoff', 'Issue handoff')
  }
  if (mode === 'select' || (pin && pin.id === ledger.history.id)) {
    await page.reload()
    await page.locator('.wb-handoff').waitFor()
    const handoff = await jsonDownload(page, 'Immutable handoff', 'handoff')
    assert.equal(handoff.runId, id)
    assert.equal(handoff.decision.hash, decision.hash)
    assert.equal(handoff.receipt.selectedModel.id, report.modelVersion)
    assert.equal(handoff.configuration.hash, r.hash)
    assert.equal(handoff.card.sha256, report.card.sha256)
    assert.equal(handoff.champion.revision, 1)
    if (pin) assert.equal(handoff.digest, ledger.handoff.digest)
    await button(page, 'Verify handoff').click()
    await button(dialog, 'Check issuance').click()
    await dialog.getByText(/Verified issuance\./).waitFor()
    await dialog.locator('textarea').fill(JSON.stringify({ ...handoff, model: model + '-modified' }))
    await button(dialog, 'Check issuance').click()
    await dialog.getByText(/Verification failed/).waitFor()
    report.issuance = { digest: handoff.digest, revision: 1, verified: true, tamperRejected: true }
    console.log('First champion, issued handoff, reload and tampering check passed.')
  }
  assert.deepEqual(errors, [])
  if (dir)
    await writeFile(
      join(dir, model + '-' + (recorded ? record.id : mode) + '.json'),
      JSON.stringify(report, null, 2) + '\n',
      {
        mode: 0o600,
      },
    )
} finally {
  await browser?.close()
  server.close()
  server.closeAllConnections()
}
