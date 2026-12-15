// Review synthetic Dev history without submitting training. No command passes this listener.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { AxeBuilder } from '@axe-core/playwright'
import { connectDesktop } from './desktop.ts'
import { loopback } from '../server/workbench/desktop.ts'
import { contracts } from '../server/workbench/schemas.ts'
import { href } from '../src/workbench/navigation.ts'

const port = Number(process.env.WB_CHECK_PORT || 4390)
const output = process.env.WB_QUALITY_SCREENSHOTS
if (output) await mkdir(output, { recursive: true, mode: 0o700 })
const root = loopback(port)
const { server, launch } = await connectDesktop(port)
server.listen(port, '127.0.0.1')
await once(server, 'listening')
let browser
let resume
const paused = new Promise((resolve) => {
  resume = resolve
})
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const page = await context.newPage()
  page.setDefaultTimeout(20000)
  const result = { previews: 0, exports: 0, interrupted: false, views: [], errors: [] }
  page.on('pageerror', (e) => result.errors.push(e.name))
  const endpoint = root + '/api/wb/preflight'
  await page.route('**/api/wb/**', async (route) => {
    const request = route.request()
    if (request.method() === 'GET') return route.continue()
    if (request.method() === 'POST' && request.url() === endpoint) {
      const body = request.postDataJSON()
      if (body.model === 'admission' && body.environment === 'dev' && body.dataset === 'admission--dev') {
        if (!result.interrupted) {
          result.interrupted = true
          await paused
          return route.abort('aborted').catch(() => {})
        }
        result.previews++
        return route.continue()
      }
    }
    if (
      request.method() === 'POST' &&
      request.url() === root + '/api/wb/export' &&
      request.postDataJSON().type === 'preflight'
    ) {
      result.exports++
      return route.continue()
    }
    result.errors.push('Unexpected transaction')
    await route.abort()
  })
  const opening = page.waitForResponse((r) => r.url() === root + '/api/wb/state')
  await page.goto(launch)
  const state = await (await opening).json()
  assert.equal(state.mode, 'cloud')
  assert.equal(state.catalog.project, 'foundation-main-42jk')
  const scope = { model: 'admission', environment: 'dev' }
  const selected = state.bindings.find((b) => b.model === scope.model && b.environment === scope.environment)
  assert.equal(selected.dataset, 'admission--dev')
  assert.equal(state.datasets.find((d) => d.id === selected.dataset)?.sensitivity, 'synthetic')
  const button = (name) => page.getByRole('button', { name, exact: true })
  const deadline = page.getByRole('spinbutton', { name: /Deadline/ })
  const budget = page.getByRole('spinbutton', { name: /Trial budget/ })
  await page.goto(root + '/' + href('train', scope))
  await deadline.fill('350')
  assert.equal(await budget.inputValue(), '')
  const stop = page.waitForRequest((r) => r.url() === endpoint)
  await button('Review training').click()
  await stop
  await button('Stop waiting').click()
  await button('Review training').waitFor()
  resume()
  assert.equal(await deadline.inputValue(), '350')
  assert.equal(await page.getByRole('alert').count(), 0)
  const review = async () => {
    const ready = page.waitForResponse((r) => r.url() === endpoint, { timeout: 180000 })
    await button('Review training').click()
    const res = await ready
    assert.equal(res.status(), 200)
    const data = await res.json()
    assert.equal(data.ready, true)
    assert.equal(data.checks.find((c) => c.name === 'Vertex metadata store').status, 'verified')
    await page.getByText('Ready for submission', { exact: true }).waitFor()
    return data
  }
  const short = await review()
  assert.equal(short.resolved.settings.timeoutSeconds, 350)
  const { samples, medianMs, suggestedTimeoutSeconds: suggested } = short.runtimeHistory
  assert.ok(samples.length)
  const durations = []
  for (const s of samples) {
    const prior = state.runs.find((r) => r.id === s.runId)
    assert.equal(prior.resolved.configSha256, short.resolved.configSha256)
    assert.equal(prior.resolved.template.sha256, short.resolved.template.sha256)
    assert.equal(prior.resolved.dataset.manifestSha256, short.resolved.dataset.manifestSha256)
    assert.equal(prior.resolved.settings.budget, short.resolved.settings.budget)
    assert.equal(prior.ingestion, 'verified')
    const ms = Date.parse(prior.finishedAt) - Date.parse(prior.startedAt)
    assert.equal(s.durationMs, ms)
    durations.push(ms)
  }
  durations.sort((a, b) => a - b)
  assert.equal(
    medianMs,
    (durations[Math.trunc((durations.length - 1) / 2)] + durations[Math.trunc(durations.length / 2)]) / 2,
  )
  assert.equal(suggested, Math.ceil((medianMs * 1.5) / 1000))
  const timing = page.locator('details.wb-runtime-history')
  await timing.locator('summary').click()
  const links = timing.getByRole('link')
  assert.equal(await links.count(), samples.length)
  for (let i = 0; i < samples.length; i++)
    assert.equal(await links.nth(i).getAttribute('href'), href('run', { ...scope, id: samples[i].runId }))
  for (const width of [1366, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 768 })
    await timing.evaluate((e) => e.scrollIntoView({ block: 'center' }))
    const report = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze()
    const violations = report.violations.map((v) => [v.id, v.nodes.map((n) => n.target)])
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)
    const view = { width, violations, overflow }
    if (violations.length || overflow) console.log(JSON.stringify(view))
    result.views.push(view)
    if (output) await page.screenshot({ path: join(output, 'timing-' + width + '.png') })
  }
  const doc = page.locator('details.wb-json').filter({ hasText: 'Complete preflight JSON' })
  await doc.locator('summary').click()
  const download = page.waitForEvent('download')
  await doc.getByRole('button', { name: 'Download JSON' }).click()
  const saved = await download
  const exported = contracts.export.parse(JSON.parse(await readFile(await saved.path(), 'utf8')))
  await saved.delete()
  assert.equal(exported.exportType, 'preflight')
  assert.deepEqual(exported.value.runtimeHistory, short.runtimeHistory)
  assert.equal(exported.value.resolved.settings.timeoutSeconds, 350)
  await button('Edit with ' + suggested + ' s deadline').click()
  await button('Review training').waitFor()
  assert.equal(await deadline.inputValue(), String(suggested))
  assert.equal(await budget.inputValue(), '')
  assert.equal(await button('Start training').count(), 0)
  assert.equal(result.previews, 1)
  const updated = await review()
  assert.notEqual(updated.runId, short.runId)
  assert.notEqual(updated.resolved.hash, short.resolved.hash)
  assert.equal(updated.resolved.settings.timeoutSeconds, suggested)
  assert.equal(updated.resolved.configSha256, short.resolved.configSha256)
  assert.equal(updated.resolved.settings.budget, short.resolved.settings.budget)
  assert.equal(updated.runtimeHistory.suggestedTimeoutSeconds, undefined)
  assert.deepEqual(updated.runtimeHistory.samples, samples)
  const latest = await (await page.request.get(root + '/api/wb/state')).json()
  assert.ok(latest.runs.every((r) => r.id !== short.runId && r.id !== updated.runId))
  assert.deepEqual(result.errors, [])
  assert.equal(result.previews, 2)
  assert.equal(result.exports, 1)
  if (output)
    await writeFile(
      join(output, 'timing.json'),
      JSON.stringify(
        { ...result, medianMs, samples, reviewedDeadline: suggested, newReview: true, submitted: false },
        null,
        2,
      ) + '\n',
    )
  assert.ok(result.views.every((v) => !v.violations.length && !v.overflow))
  console.log(
    'Timing verified. Interrupted read preserved settings. Two real reviews, exact evidence download, matching source records, no submission.',
  )
} finally {
  resume()
  await browser?.close()
  server.close()
  server.closeAllConnections()
}
