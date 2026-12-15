import { expect, test, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import type { DashboardResponse, Run, State } from '../../src/corporate'
import { verifyDownloads } from './downloads'

const root = process.env.WB_BROWSER_TMP!
const repository = 'https://github.com/bswrundquist/vertex-ai-pipelines'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const link = (page: Page, name: string) => page.getByRole('link', { name, exact: true })
const dialog = (page: Page) => page.getByRole('dialog')
const state = async (page: Page): Promise<State> => (await page.request.get('/api/wb/state')).json()
const runId = (page: Page) => new URLSearchParams(page.url().split('?')[1]).get('id')!
const getRun = async (page: Page) => (await state(page)).runs.find(r => r.id === runId(page))!

// UI completion can precede projection. Persist the exact observation that
// passed the outbox check, including after reevaluation and cancellation.
async function syncedState(page: Page): Promise<State> {
  let snapshot: State | undefined
  await expect.poll(async () => {
    snapshot = await state(page)
    return snapshot.sync
  }, { timeout: 30_000, message: 'Waiting for the worker to project all accepted events' })
    .toEqual({ pending: 0, quarantined: 0 })
  return snapshot!
}

async function interrupted(path: string, exercise: () => Promise<void>) {
  const file = await realpath(path)
  expect(root).toMatch(/wb-browser-[^/]+$/)
  expect(file.startsWith(root + sep)).toBeTruthy()
  await rename(file, file + '.simulated-outage')
  try { await exercise() }
  finally { await rename(file + '.simulated-outage', file) }
}

async function review(page: Page) {
  await button(page, 'Review training').click()
  await expect(page.getByText('Ready for submission', { exact: true })).toBeVisible({ timeout: 90_000 })
  await expect(page.getByText('Not checked', { exact: true })).toBeVisible()
  await expect(page.getByText('Execution manifest', { exact: true })).toBeVisible()
}

async function launch(page: Page, name: string) {
  await button(page, name).click()
  await expect(page).toHaveURL(/#\/workbench\/run\?[^#]+id=run-/)
  await expect(page.getByRole('heading', { name: 'Confirmed timeline' })).toBeVisible()
}

async function completed(page: Page) {
  await expect(page.getByRole('heading', { name: 'Performance comparison' })).toBeVisible({ timeout: 130_000 })
  await expect(page.getByRole('region', { name: 'Comparison evidence' })).toContainText('Pipeline baseline')
  await expect(page.getByText('Fixture verified')).toBeVisible()
  const run = await getRun(page)
  expect(run.execution).toBe('succeeded')
  expect(run.ingestion).toBe('verified')
  expect(run.evaluation).toBe('eligible')
  expect(run.receipt?.runId).toBe(run.id)
  return run
}

async function approve(page: Page, gate: 'training' | 'acceptance' | 'handoff') {
  await button(page, 'Approve ' + gate).click()
  await expect(button(page, 'Confirm approval')).toBeDisabled()
  await dialog(page).getByLabel('Reason').fill('Synthetic review · verified ' + gate)
  await button(page, 'Confirm approval').click()
  await expect(dialog(page)).not.toBeVisible()
  await expect(page.getByText(gate[0].toUpperCase() + gate.slice(1) + ' approved', { exact: true })).toBeVisible()
}

async function accept(page: Page) {
  await button(page, 'Accept champion').click()
  await button(page, 'Confirm selection').click()
  await expect(page.getByText('Current champion', { exact: true })).toBeVisible()
}

test('clean local workbench from registration through destination handoff', async ({ page, context }, info) => {
  const evidence = resolve(process.env.WB_BROWSER_EVIDENCE || info.outputPath('evidence'))
  await mkdir(evidence, { recursive: true })
  const errors: string[] = []
  const refreshes: { runs: number; champions: number; bytes: number }[] = []
  const changedChampions = new Set<string>()
  // The workflow closes the initial tab during training and reopens a deep link.
  context.on('response', async response => {
    if (!response.url().includes('/api/wb/state?since=') || !response.ok()) return
    // A navigation can discard an in-flight poll.
    const update: DashboardResponse | null = await response.json().catch(() => null)
    if (!update?.partial) return
    for (const champion of update.champions) {
      if (update.runs.some(r => r.id === champion.runId)) changedChampions.add(champion.runId)
    }
    refreshes.push({
      runs: update.runs.length, champions: update.champions.length,
      bytes: Buffer.byteLength(JSON.stringify(update)),
    })
  })
  context.on('weberror', event => errors.push(event.error().message))
  const capture = async (name: string, width = 1440, height = 920) => {
    await page.setViewportSize({ width, height })
    await page.evaluate(() => document.fonts.ready)
    await page.evaluate(() => {
      window.scrollTo(0, 0)
      return new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
    })
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1)
    await page.screenshot({ path: join(evidence, name + '.png'), animations: 'disabled' })
  }
  let dev: Run, qa: Run, prod: Run, failedId = ''
  await test.step('clean setup and registration', async () => {
    await page.goto('/workbench/')
    const initial = await state(page)
    expect(initial.mode).toBe('local')
    expect(initial.models).toHaveLength(0)
    await expect(button(page, 'Load synthetic workspace')).toBeVisible()
    await capture('01-empty', 1280, 800)
    await button(page, 'Load synthetic workspace').click()
    await expect(page.getByRole('region', { name: 'Portfolio table' })).toBeVisible({ timeout: 90_000 })
    await page.getByPlaceholder('Search models or owners').fill('Acute care')
    await expect(page.locator('tbody tr')).toHaveCount(2)
    await page.getByPlaceholder('Search models or owners').clear()
    await link(page, 'Register model').click()
    const form = dialog(page)
    await form.getByLabel('Model name').fill('Review cohort')
    await form.getByLabel('Owner or team').fill('Synthetic review')
    await form.getByLabel('Purpose').fill('Verify independent configuration and evidence.')
    await form.getByLabel('Starting configuration').selectOption('admission')
    await button(page, 'Review model').click()
    await button(page, 'Preview changes').click()
    await expect(form).toContainText('review-cohort')
    await button(page, 'Apply changes').click()
    await expect(page.getByRole('heading', { level: 1, name: 'Review cohort' })).toBeVisible()
    await page.getByRole('navigation', { name: 'Workbench' }).getByText('Pipeline connections').click()
    await button(page, 'Connect pipeline').click()
    await form.getByLabel('HTTPS Git repository').fill(repository)
    await button(page, 'Discover pipelines').click()
    await form.getByLabel('Entry point').selectOption('simple_classification')
    await form.getByLabel('Pipeline ID').fill('browser-fit')
    await form.getByLabel('Display name').fill('Synthetic fit α')
    await button(page, 'Review connection').click()
    await button(page, 'Preview changes').click()
    await button(page, 'Apply changes').click()
    await expect(page.getByText('Synthetic fit α', { exact: true })).toBeVisible()
  })
  await test.step('preflight, training and independent browser session', async () => {
    await page.getByRole('navigation', { name: 'Workbench' }).getByText('Overview').click()
    await page.locator('.page-title').getByRole('link', { name: 'New run' }).click()
    await page.getByLabel('Pipeline version').selectOption('browser-fit')
    await page.getByLabel('Trial budget').fill('3')
    await review(page)
    await capture('02-review')
    await launch(page, 'Start training')
    const deepLink = page.url()
    await page.close()
    page = await context.newPage()
    await page.goto(deepLink)
    dev = await completed(page)
    expect(dev.request.overrides?.budget).toBe(3)
    expect(dev.resolved.pipeline.id).toBe('browser-fit')
    expect(dev.receipt?.selectedModel.family).toBeTruthy()
    expect(dev.decision?.comparisons[0].outcome).toBe('no baseline')
    await capture('03-comparison', 1280, 800)
    await button(page, 'Thresholds').click()
    await button(page, 'Compare thresholds').click()
    await expect(page).toHaveURL(/filter=thresholds/)
    const inspection = dialog(page)
    await expect(inspection.getByRole('table', { name: 'Threshold split results' })).toBeVisible({ timeout: 90000 })
    await expect(inspection.getByRole('radio')).toHaveCount(14)
    await expect(inspection).toContainText('Final test rows excluded')
    await inspection.getByLabel('Try a threshold').fill('0.375')
    await page.route('**/api/wb/check-metrics', route => route.fulfill({
      status: 503, json: { error: 'Synthetic interruption during cutoff verification.' },
    }), { times: 1 })
    await button(page,'Calculate').click()
    await expect(inspection.getByRole('alert')).toContainText('Requested cutoff · 0.375')
    await expect(inspection.getByRole('link',{name:'Use rule in new run'})).toHaveCount(0)
    await expect(inspection.getByText(/Metric checks passed/)).toHaveCount(0)
    await expect(inspection.getByText('Verified metrics and development results')).toHaveCount(0)
    await button(page,'Retry verification').click()
    await expect(inspection.getByRole('radio', {name:'Custom cutoff'})).toBeChecked({ timeout: 90000 })
    await expect(inspection).toContainText('Metric checks passed')
    await capture('03a-thresholds',1280,800)
    await inspection.getByText('Verified metrics and development results', {exact:true}).click()
    const metricsDownload = page.waitForEvent('download')
    await inspection.getByRole('button', { name:'Download JSON' }).click()
    const saved = JSON.parse(await readFile(await (await metricsDownload).path(), 'utf8'))
    expect(saved.exportType).toBe('metric-check')
    expect(saved.value.runId).toBe(dev.id)
    expect(saved.value.finalMetrics.test).toEqual(dev.receipt!.metrics)
    expect(saved.value.development.rules.preview).toEqual({deployment:'fixed',fixed:0.375})
    expect(saved.value.development.classOrder).toEqual(dev.resolved.config.class_order)
    expect(saved.value.options.find((o: {name:string}) => o.name === 'preview').cutoff).toBe(0.375)
    await Promise.all([page.waitForURL(url => url.hash.startsWith('#/workbench/train?') && url.hash.includes('study=run-')),
      link(page,'Use rule in new run').click()])
    await expect(page.getByRole('combobox', { name: 'Operating rule', exact: true })).toHaveValue('fixed')
    await expect(page.getByRole('spinbutton', { name: 'Positive threshold', exact: true })).toHaveValue('0.375')
    await page.getByRole('combobox', { name: 'Operating rule', exact: true }).selectOption('recall_at_max_alert_rate')
    await page.getByRole('spinbutton', { name: 'Maximum alert rate', exact: true }).fill('0.25')
    await review(page)
    await expect(page.locator('main')).toContainText('Maximize recall with an alert limit of 0.25')
    await page.goto(deepLink)
    await button(page,'Compare thresholds').click()
    await inspection.getByText('Try an alert limit, error costs or a performance constraint').click({ timeout: 90000 })
    await inspection.getByRole('spinbutton', {name:'Maximum alert rate'}).fill('0.18')
    await button(page,'Calculate rule').click()
    await expect(inspection.getByRole('radio', {name:/Preview .*alert limit of 0.18/})).toBeChecked({timeout:90000})
    await Promise.all([page.waitForURL(url => url.hash.includes('constraint=0.18')), link(page,'Use rule in new run').click()])
    await expect(page.getByRole('combobox', {name:'Operating rule'})).toHaveValue('recall_at_max_alert_rate')
    await expect(page.getByRole('spinbutton', {name:'Maximum alert rate'})).toHaveValue('0.18')
    await page.goto(deepLink)
    expect((await state(page)).runs).toHaveLength(1)
    await page.getByText('Frozen split roles and counts').click()
    await expect(page.locator('main')).toContainText('calibration')
    await expect(page.locator('main')).toContainText('threshold')
    await page.getByText('Decision evidence and rules').click()
    const decision = page.locator('details').filter({ has: page.locator('summary', { hasText: 'Decision evidence and rules' }) }).last()
    await decision.getByRole('button', { name: 'Copy JSON' }).click()
    // JSON copy reauthorizes the record first. Wait for the same success
    // feedback shown to a reviewer before reading the system clipboard.
    await expect(decision.getByRole('status')).toHaveText('Copied JSON')
    const copied = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))
    expect(copied.value.hash).toBe(dev.decision?.hash)
    const download = page.waitForEvent('download')
    await decision.getByRole('button', { name: 'Download JSON' }).click()
    expect(JSON.parse(await readFile(await (await download).path(), 'utf8'))).toEqual(copied)
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }))
    await button(page, 'Copy page link').click()
    await expect(dialog(page).getByRole('textbox')).toHaveValue(deepLink)
    await button(page, 'Close dialog').click()
    await page.evaluate(() => Reflect.deleteProperty(navigator, 'clipboard'))
  })
  await test.step('verified HTML, isolated preview, download and missing card recovery', async () => {
    const card = dev.receipt!.card!
    await button(page, 'Open model card').click()
    const frame = page.locator('iframe[title="Isolated model card"]')
    await expect(frame).toHaveAttribute('sandbox', '')
    await expect(frame.contentFrame().locator('body')).toContainText(/model|classification/i)
    await expect(frame.contentFrame().locator('script, form, a[href], iframe')).toHaveCount(0)
    await capture('04-model-card')
    await button(page, 'Close dialog').click()
    const downloaded = page.waitForEvent('download')
    await link(page, 'Download').click()
    const bytes = await readFile(await (await downloaded).path())
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(card.sha256)
    await interrupted(card.uri, async () => {
      await button(page, 'Open model card').click()
      await expect(page.getByText(/Card missing\. Training status/)).toBeVisible()
      await expect(page.getByText(/This policy requires a verified card/)).toBeVisible()
      await expect(button(page, 'Accept champion')).toHaveCount(0)
      await capture('05-missing-card')
    })
    await button(page, 'Recheck').click()
    await expect(button(page, 'Recheck')).not.toBeVisible()
    await expect.poll(async () => (await getRun(page)).card).toBe('verified')
    await accept(page)
  })
  await test.step('QA destination failure, linked retry and approval', async () => {
    await link(page, 'Retrain in QA').click()
    await review(page)
    const dataset = (await state(page)).datasets.find(d => d.id === 'review-cohort--qa')!
    await interrupted(dataset.inputManifest, async () => {
      await launch(page, 'Retrain in QA')
      await expect(page.getByText('Training failed', { exact: true })).toBeVisible({ timeout: 90_000 })
      await expect(page.locator('.wb-stages')).toContainText('Not run')
      await expect(page.locator('.wb-stages')).not.toContainText('Waiting')
      await expect(page.getByRole('alert').filter({ hasText: 'Registered file is missing' })).toBeVisible()
      await expect(link(page, 'Review destination inputs')).toHaveAttribute('href', /model=review-cohort&environment=qa/)
      failedId = runId(page)
      await capture('06-failed', 1280, 800)
    })
    await link(page, 'Retry training').click()
    await review(page)
    await launch(page, 'Retrain in QA')
    qa = await completed(page)
    expect(qa.id).not.toBe(failedId)
    expect(qa.request.retryOf).toBe(failedId)
    expect(qa.attempt).toBe(2)
    expect(qa.request.sourceRunId).toBe(dev.id)
    await capture('07-approval')
    await approve(page, 'acceptance')
    await accept(page)
  })
  await test.step('production gates, export and authoritative verification', async () => {
    await link(page, 'Retrain in Production').click()
    await review(page)
    await launch(page, 'Request training approval')
    await approve(page, 'training')
    prod = await completed(page)
    expect(prod.request.sourceRunId).toBe(qa.id)
    expect(new Set([dev, qa, prod].map(r => r.resolved.dataset.fingerprint)).size).toBe(3)
    expect(new Set([dev, qa, prod].map(r => r.receipt!.selectedModel.id)).size).toBe(3)
    await approve(page, 'acceptance')
    await accept(page)
    await approve(page, 'handoff')
    await button(page, 'Create handoff').click()
    await button(page, 'Issue handoff').click()
    await expect(page.getByText('Immutable handoff')).toBeVisible()
    await capture('08-handoff')
    await page.getByText('Immutable handoff').click()
    const download = page.waitForEvent('download')
    await page.locator('.wb-json[open]').filter({ hasText: 'Immutable handoff' }).getByRole('button', { name: 'Download JSON' }).click()
    const file = await download
    expect(file.suggestedFilename()).toContain('review-cohort-prod-handoff-' + prod.id + '-v1.json')
    const handoff = JSON.parse(await readFile(await file.path(), 'utf8'))
    expect(handoff.runId).toBe(prod.id)
    expect(handoff.approvals).toHaveLength(3)
    await button(page, 'Verify handoff').click()
    await button(page, 'Check issuance').click()
    await expect(dialog(page)).toContainText('Verified issuance')
    await dialog(page).getByLabel('Handoff JSON').fill(JSON.stringify({ ...handoff, issuer: 'tampered' }))
    await button(page, 'Check issuance').click()
    await expect(dialog(page)).toContainText('Verification failed')
    await button(page, 'Close dialog').click()
    const validated = await verifyDownloads(page, prod.id)
    await writeFile(join(evidence, 'downloads-report.json'), JSON.stringify({ run: prod.id, validated }, null, 2) + '\n')
  })
  await test.step('catalog event and multi-environment portfolio', async () => {
    await page.getByRole('navigation', { name: 'Workbench' }).getByText('Resources & settings').click()
    await page.getByLabel('Catalog record type').selectOption('handoff')
    await syncedState(page)
    await button(page, 'Read history').click()
    await button(page, 'handoff').first().click()
    await dialog(page).getByRole('button', { name: 'Copy JSON' }).click()
    await expect(dialog(page).getByRole('status').filter({ hasText: 'Copied JSON' })).toHaveCount(1)
    expect(JSON.parse(await page.evaluate(() => navigator.clipboard.readText())).exportType).toBe('catalog-event')
    await button(page, 'Close dialog').click()
  })
  await test.step('measured candidate comparisons and stale-policy recovery', async () => {
    await page.getByRole('navigation', { name: 'Workbench' }).getByText('Overview').click()
    await expect(page.getByRole('heading', { name: 'Review cohort', level: 1 })).toBeVisible()
    await page.locator('.wb-environment select').selectOption('dev')
    await expect(page).toHaveURL(/overview.*environment=dev/)
    await page.locator('.page-title').getByRole('link', { name: 'New run' }).click()
    await page.getByLabel('Pipeline version').selectOption('browser-fit')
    await page.getByLabel('Feature selection').selectOption('weak')
    await review(page)
    await expect(page.locator('.wb-runtime-history')).toHaveCount(0)
    await launch(page, 'Start training')
    const compareUrl = page.url()
    await expect(page.getByRole('heading', { name: 'Performance comparison' })).toBeVisible({ timeout: 130_000 })
    const candidate = await getRun(page)
    expect(candidate.evaluation).toBe('ineligible')
    expect(candidate.decision?.comparisons.slice(0, 2).map(c => c.baselineId)).toEqual([dev.id, dev.id])
    await expect(page.getByRole('region', { name: 'Comparison evidence' }).getByText('Worse', { exact: true }).first()).toBeVisible()
    await capture('09-measured-comparison', 1440, 1024)
    await page.getByRole('navigation', { name: 'Workbench' }).getByText('Resources & settings').click()
    await page.locator('summary').filter({ hasText: /^Binding · review-cohort--dev · v1$/ }).click()
    await button(page, 'Edit champion rule').click()
    await dialog(page).getByLabel('Required improvement').fill('0.01')
    await button(page, 'Review policy').click()
    await button(page, 'Preview changes').click()
    await expect(dialog(page)).toContainText('policy / margin')
    await button(page, 'Apply changes').click()
    await expect(dialog(page)).not.toBeVisible()
    await page.goto(compareUrl)
    await expect(page.getByText(/The current policy differs/)).toBeVisible()
    await button(page, 'Reevaluate decision').click()
    await button(page, 'Reevaluate').click()
    await expect.poll(async () => (await getRun(page)).decision?.policy.margin).toBe(0.01)
    await expect(page.getByText(/The current policy differs/)).toHaveCount(0)
    expect((await getRun(page)).resolved.binding.policy.margin).toBe(0.005)
    await page.getByRole('navigation', { name: 'Workbench' }).getByText('Overview').click()
    await expect(page.getByRole('group', { name: 'Candidate scores in request order' })).toBeVisible()
    await capture('10-overview')
  })
  await test.step('multi-environment portfolio', async () => {
    await page.getByRole('navigation', { name: 'Workbench' }).getByText('Portfolio').click()
    await expect(page.getByText('Rev 1', { exact: true })).toHaveCount(3)
    await capture('11-portfolio')
    await capture('12-laptop', 1280, 800)
    const snapshot = await syncedState(page)
    expect(snapshot.runs).toHaveLength(5)
    expect(snapshot.champions).toHaveLength(3)
    // A manual refresh of an unchanged workspace keeps the portfolio intact.
    const waiting = page.waitForResponse(r => r.url().includes('/api/wb/state?since='))
    await button(page, 'Refresh workspace').click()
    const idle: DashboardResponse = await (await waiting).json()
    expect(idle.partial).toBe(true)
    expect(idle.runs).toEqual([])
    expect(idle.champions).toEqual([])
    expect(idle).not.toHaveProperty('bindings')
    await expect(page.getByText('Rev 1', { exact: true })).toHaveCount(3)
    await writeFile(join(evidence, 'refresh-report.json'), JSON.stringify({
      idleBytes: Buffer.byteLength(JSON.stringify(idle)), snapshotBytes: Buffer.byteLength(JSON.stringify(snapshot)),
      runs: snapshot.runs.length, champions: snapshot.champions.length, refreshes,
    }, null, 2) + '\n')
    expect(changedChampions).toEqual(new Set(snapshot.champions.map(c => c.runId)))
    expect(refreshes.every(r => r.runs < snapshot.runs.length)).toBe(true)
    await writeFile(join(evidence, 'browser-report.json'), JSON.stringify({
      mode: snapshot.mode, createdAt: new Date().toISOString(), browser: context.browser()?.version(),
      runs: snapshot.runs.map(r => ({ id: r.id, environment: r.environment, execution: r.execution, card: r.card,
        outcomes: r.decision?.comparisons.map(c => c.outcome), approvals: r.approvals.map(a => a.gate), comparison: r.evaluation, handoff: !!r.handoff,
        revision: r.accepted?.revision, source: r.request.sourceRunId, retryOf: r.request.retryOf,
        artifactCount: r.receipt?.artifacts.length, cardSha256: r.receipt?.card?.sha256 })),
      catalog: snapshot.sync, errors,
    }, null, 2) + '\n')
    console.log('Browser evidence in', evidence)
    expect(errors).toEqual([])
  })
  await test.step('request and confirm cancellation on the original running job', async () => {
    await page.goto('/workbench/#/workbench/overview?model=review-cohort&environment=dev')
    await page.locator('.page-title').getByRole('link', { name: 'New run' }).click()
    await page.getByLabel('Pipeline version').selectOption('browser-fit')
    await page.getByLabel('Trial budget').fill('3')
    await review(page)
    const history = page.locator('.wb-runtime-history')
    await history.locator('summary').click()
    await expect(history.getByRole('link')).toHaveCount(1)
    await expect(history.getByRole('link')).toHaveAttribute('href', new RegExp(dev.id + '$'))
    await launch(page, 'Start training')
    await expect.poll(async () => (await getRun(page)).jobState).toBe('running')
    const before = await getRun(page)
    expect(before.runtimeHistory?.samples.map(s => s.runId)).toEqual([dev.id])
    await button(page, 'Cancel run').click()
    const requested = page.waitForResponse(response => response.url().endsWith('/api/wb/command'))
    await button(page, 'Request cancellation').click()
    const intent: Run = await (await requested).json()
    expect(intent.execution).toBe('cancel requested')
    expect(intent.id).toBe(before.id)
    await expect(page.locator('.wb-stages')).toContainText('Cancelled')
    await expect(link(page, 'Retry training')).toBeVisible()
    await page.reload()
    await expect(page.locator('.wb-stages')).toContainText('Cancelled')
    await expect(page.locator('.wb-stages')).not.toContainText('Waiting')
    await expect(page.getByText(/Cancellation confirmed\. No candidate was recorded/)).toBeVisible()
    await expect(page.getByText(/Trainer exited without a verified receipt/)).toHaveCount(0)
    await expect(link(page, 'Review destination inputs')).toHaveCount(0)
    const confirmed = await getRun(page)
    expect(confirmed.runtimeHistory).toEqual(before.runtimeHistory)
    expect(confirmed.resolved.job).toBe(before.resolved.job)
    expect(confirmed.operationId).toBe(before.operationId)
    expect(confirmed.execution).toBe('cancelled')
    expect(confirmed.error).toBeUndefined()
    expect(confirmed.receipt).toBeUndefined()
    const snapshot = await syncedState(page)
    await capture('13-cancelled', 1280, 800)
    await writeFile(join(evidence, 'cancellation-report.json'), JSON.stringify({
      run: confirmed.id, operation: confirmed.operationId, job: confirmed.resolved.job,
      states: [before.execution, intent.execution, confirmed.execution],
      timeline: confirmed.timeline, catalog: snapshot.sync, errors,
    }, null, 2) + '\n')
    expect(errors).toEqual([])
  })
})

// This case also runs on its own against a newly seeded disposable workspace.
// It exercises registration from an approved publication without cloning an
// existing binding or using the administrative JSON editor.
test('guided onboarding from an unbound model through destination preflight', async ({ page }) => {
  await page.goto('/workbench/')
  const initial = await state(page)
  expect(initial.mode).toBe('local')
  if (!initial.models.length) await button(page, 'Load synthetic workspace').click()
  await expect(page.getByRole('region', { name: 'Portfolio table' })).toBeVisible({ timeout: 90_000 })
  const before = await state(page)
  const original = before.bindings.find(b => b.model === 'admission' && b.environment === 'dev')!
  const d = before.datasets.find(d => d.id === original.dataset)!
  const model = 'independent-review'
  const id = model + '--dev'
  const form = dialog(page)
  const field = (label: string) => form.getByLabel(label, { exact: true })
  const apply = async () => {
    await button(page, 'Apply changes').click()
    await expect(form).not.toBeVisible()
  }
  await link(page, 'Register model').click()
  await field('Model name').fill('Independent review')
  await field('Owner or team').fill('Synthetic research')
  await field('Purpose').fill('Check guided registration against an approved synthetic publication.')
  await field('Task').selectOption(d.task)
  await field('Target column').fill(d.target)
  await field('Horizon in days (optional)').fill('30')
  await button(page, 'Review model').click()
  await button(page, 'Preview changes').click()
  await apply()
  await expect(page.getByRole('heading', {name:'Independent review', level:1})).toBeVisible()
  expect((await state(page)).bindings.some(b=>b.model===model)).toBe(false)
  const go = (section: string) => page.goto('/workbench/#/workbench/' + section + '?model=' + model + '&environment=dev')
  await go('data')
  await button(page, 'Register dataset').click()
  for (const [label, value] of Object.entries({
    'Dataset ID':id, 'GCP data project':d.dataProject, Publisher:d.owner,
    'Declared sensitivity':d.sensitivity, 'Data contract':d.contractVersion, 'Split strategy':d.split,
    'Ordered rows':String(d.rows), 'Approved features in order':d.features.join(', '),
    'Approved manifest with generation':d.inputManifest, 'Manifest SHA-256':d.manifestSha256,
    'Dataset fingerprint':d.fingerprint,
  })) await field(label).fill(value)
  await button(page, 'Review registration').click()
  await button(page, 'Preview changes').click()
  await apply()
  await go('resources')
  await button(page,'Configure binding').click()
  await expect(form).toContainText('Create binding')
  await expect(field('Training pipeline')).toBeDisabled()
  await field('Approved dataset').selectOption(id)
  await field('Training pipeline').selectOption(original.pipeline)
  await button(page,'Quality and approvals').click()
  await expect(field('Minimum quality')).toHaveValue('')
  await button(page,'Preview changes').click()
  expect(await field('Minimum quality').evaluate(el=>(el as HTMLInputElement).validity.valueMissing)).toBe(true)
  await field('Minimum quality').fill('0.55')
  await field('Minimum evaluation rows').fill('100')
  await field('Before training').check()
  await button(page,'Preview changes').click()
  await expect(form).toContainText(id)
  await apply()
  const after = await state(page)
  const added = after.bindings.find(b=>b.id===id)!
  expect(added.revision).toBe(1)
  expect(added.policy.approvals).toEqual(['training'])
  expect(added.policy.quality).toBe(0.55)
  expect(added.policy.minRows).toBe(100)
  expect(after.bindings.find(b=>b.id===original.id)).toEqual(original)
  await go('train')
  await expect(page.getByLabel('Approved dataset',{exact:true})).toHaveValue(id)
  await review(page)
  await expect(button(page,'Request training approval')).toBeVisible()
  expect((await syncedState(page)).runs.length).toBe(before.runs.length)
})
