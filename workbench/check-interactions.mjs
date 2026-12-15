// Browser behavior against the configured private GCP API. Does not submit commands.
// Intercept reads for disconnected, access-revoked and unbound-family fixtures.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { AxeBuilder } from '@axe-core/playwright'
import { connectDesktop } from './desktop.ts'
import { loopback } from '../server/workbench/desktop.ts'
import { href } from '../src/workbench/navigation.ts'

const port = Number(process.env.WB_CHECK_PORT || 4387)
const root = loopback(port)
const output = process.env.WB_QUALITY_SCREENSHOTS
if (output) await mkdir(output, { recursive: true, mode: 0o700 })
const { server, launch } = await connectDesktop(port)
server.listen(port, '127.0.0.1')
await once(server, 'listening')
let browser
const evidence = { checks: [], violations: [], errors: [] }
const ok = (label) => {
  evidence.checks.push(label)
  console.log(label)
}
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  page.on('pageerror', (e) => evidence.errors.push(e.name))
  // The application must offer a usable fallback, without modifying the host clipboard.
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async () => {
          throw Error('unavailable')
        },
      },
    }),
  )
  let simulated = ''
  await page.route('**/api/wb/**', (route) => {
    const request = route.request()
    if (request.method() !== 'GET') {
      evidence.errors.push('Unexpected write')
      return route.abort()
    }
    if (simulated && new URL(request.url()).pathname === '/api/wb/state') {
      return simulated === 'offline'
        ? route.abort('internetdisconnected')
        : route.fulfill({ status: 403, json: { error: 'Session access revoked.' } })
    }
    return route.continue()
  })
  const inspect = async (name) => {
    if (output) await page.screenshot({ path: join(output, name + '.png') })
    const width = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    assert.ok(width <= 1, name + ' overflows by ' + width)
    const report = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze()
    for (const v of report.violations)
      evidence.violations.push({ name, rule: v.id, targets: v.nodes.slice(0, 4).map((n) => n.target) })
  }
  const button = (name) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const combo = page.getByRole('combobox', { name: 'Find in workbench' })
  const opened = page.waitForResponse((r) => r.url() === root + '/api/wb/state')
  await page.goto(launch)
  const state = await (await opened).json()
  assert.equal(state.mode, 'cloud')
  assert.equal(state.catalog.project, 'foundation-main-42jk')
  const completed = state.runs.filter(
    (r) =>
      r.model === 'admission' &&
      r.environment === 'dev' &&
      r.receipt &&
      r.resolved.dataset.sensitivity === 'synthetic',
  )
  const sample = completed.find((r) => r.handoff) ?? completed[0]
  assert.ok(sample, 'Complete the synthetic admission run before checking live result navigation.')
  const scope = { model: 'admission', environment: 'dev' }
  await page.locator('#main-content').waitFor()
  const checkNavigation = async (container) => {
    const group = container.getByRole('navigation', { name: 'Workbench', exact: true })
    const order = await group.locator('.wb-nav-heading, .wb-selector label, a').allTextContents()
    assert.deepEqual(order.slice(0, 3), ['Portfolio', 'Model families', 'Model'])
    const start = order.indexOf('Configuration')
    assert.ok(order.indexOf('Data') >= 0 && order.indexOf('Data') < start)
    assert.deepEqual(order.slice(start), ['Configuration', 'Source Data', 'Pipeline connections', 'Resources & settings'])
  }
  await checkNavigation(page)
  await page.keyboard.press('Meta+k')
  await combo.waitFor()
  assert.ok(await combo.evaluate((e) => e === document.activeElement), 'Find must take keyboard focus')
  await inspect('find')
  await page.keyboard.press('ArrowDown')
  const selected = dialog.getByRole('option', { selected: true })
  assert.equal(await combo.getAttribute('aria-activedescendant'), await selected.getAttribute('id'))
  await combo.fill('no-match-12345')
  await page.getByText(/No matching records/).waitFor()
  await inspect('find-empty')
  await combo.fill(sample.operationId)
  await page.keyboard.press('Enter')
  await page.waitForURL(root + '/' + href('run', { ...scope, id: sample.id }))
  await page.locator('.wb-performance').waitFor()
  assert.equal(await page.evaluate(() => document.activeElement.id), 'main-content')
  assert.equal(await page.getByRole('link', { name: 'Open Vertex job' }).getAttribute('href'), sample.jobUrl)
  await button('Copy page link').click()
  assert.equal(await dialog.locator('textarea').inputValue(), page.url())
  assert.ok(!page.url().includes('connect='))
  await inspect('copy-fallback')
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  ok('Keyboard search, no results, operation deep link, Vertex link and clipboard fallback')
  await button('Timeline').click()
  assert.ok(await page.locator('.wb-history h2').evaluate((e) => e === document.activeElement))
  const history = page.waitForResponse((r) => r.url().startsWith(root + '/api/wb/history?'))
  await page.getByRole('link', { name: 'Catalog history', exact: true }).click()
  const response = await history
  assert.equal(response.status(), 200)
  const { events } = await response.json()
  assert.ok(events.length > 0)
  assert.ok(
    events.every(
      (e) => e.id === sample.id && e.environment === 'dev' && e.model === 'admission' && e.kind === 'run',
    ),
  )
  assert.equal(new Set(events.map((e) => e.eventId)).size, events.length)
  const newest = events.reduce((a, b) => (a.revision > b.revision ? a : b))
  if (sample.handoff) assert.ok(newest.value.handoff.digest === sample.handoff.digest)
  evidence.catalog = {
    id: sample.id,
    count: events.length,
    latestRevision: newest.revision,
    action: newest.action,
  }
  const table = page.locator('.wb-catalog-table')
  await table.locator('tbody tr').first().waitFor()
  assert.equal(await table.locator('tbody tr').count(), events.length)
  await table.locator('button').first().click()
  await dialog.getByText('Catalog event', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  const all = page.waitForResponse((r) => r.url().startsWith(root + '/api/wb/history?'))
  await page.getByRole('link', { name: 'All records', exact: true }).click()
  const first = await (await all).json()
  assert.ok(first.cursor, 'This check expects a populated set of synthetic Dev catalog events.')
  const older = page.waitForResponse((r) => r.url().startsWith(root + '/api/wb/history?'))
  await button('Older events').click()
  const second = await (await older).json()
  assert.ok(
    second.events.length > 0 &&
      second.events.every((e) => !first.events.some((f) => f.eventId === e.eventId)),
  )
  await page.getByText('Page 2', { exact: true }).waitFor()
  await button('Newer events').click()
  await page.getByText('Page 1', { exact: true }).waitFor()
  ok('Real BigQuery scoped run history, event details, revision and two-way pagination')
  await page.goto(root + '/' + href('runs', scope))
  await page.getByLabel('Run status').selectOption('failed')
  await page.waitForURL(/filter=failed/)
  await page.reload()
  await page.locator('.wb-run-table').waitFor()
  assert.equal(await page.getByLabel('Run status').inputValue(), 'failed')
  await page.locator('.wb-run-table a').first().click()
  await page.locator('.wb-history').waitFor()
  await inspect('failure')
  await page.goBack()
  assert.equal(await page.getByLabel('Run status').inputValue(), 'failed')
  await page.getByLabel('Run status').selectOption('')
  await page.getByPlaceholder('Search model, run or actor').fill('no-results-xyz')
  await page.getByText('No matching runs', { exact: true }).waitFor()
  await button('Clear filters').click()
  await page.locator('.wb-run-table').waitFor()
  ok('Failed run, back navigation, saved status, empty search and clear')
  await page.setViewportSize({ width: 390, height: 844 })
  await button('Open navigation').click()
  await checkNavigation(dialog)
  await inspect('menu-mobile')
  await dialog.getByRole('link', { name: 'Data', exact: true }).click()
  await page.locator('.wb-data-table').waitFor()
  await button('Open navigation').click()
  await page.locator('#wb-menu-model').selectOption('state')
  await dialog.waitFor({ state: 'hidden' })
  await page.waitForURL(/data\?model=state&environment=dev/)
  await page.getByText('state--dev · v1').first().waitFor()
  await button('Open navigation').click()
  await dialog.getByText('View permissions').click()
  await page.getByText('Google Cloud CLI and IAP').waitFor()
  await inspect('permissions-mobile')
  assert.equal(
    await page.evaluate(
      () =>
        new Set([...document.querySelectorAll('[id]')].map((n) => n.id)).size ===
        document.querySelectorAll('[id]').length,
    ),
    true,
  )
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  ok('Mobile menu, model switch preserving section and environment, nested permissions and Escape')
  await page.setViewportSize({ width: 1366, height: 768 })
  simulated = 'offline'
  await button('Refresh workspace').click()
  await page.getByText(/Showing the last loaded state from/).waitFor()
  assert.ok(await page.locator('.wb-data-table').isVisible())
  await inspect('offline')
  simulated = ''
  await button('Retry').click()
  await page.getByText(/Showing the last loaded state from/).waitFor({ state: 'hidden' })
  simulated = 'denied'
  await button('Refresh workspace').click()
  await button('Retry connection').waitFor()
  assert.equal(await page.locator('#main-content,.wb-data-table,.wb-nav').count(), 0)
  await inspect('access-lost')
  simulated = ''
  await button('Retry connection').click()
  await page.locator('.wb-data-table').waitFor()
  ok('Simulated disconnection and access revocation, sensitive UI cleared, authenticated recovery')
  // A family with no Dev binding or history should still be discoverable.
  const family = 'Forecast & Δ / 2'
  const unbound = { ...state.models[0], id: 'unbound', name: 'Unbound example', family }
  await page.route('**/api/wb/state*', route => route.fulfill({
    json: { ...state, models: [...state.models, unbound] },
  }))
  await page.reload()
  await page.locator('.wb-data-table').waitFor()
  await page.keyboard.press('Meta+k')
  await combo.fill(family)
  await page.keyboard.press('Enter')
  await page.waitForURL(root + '/' + href('family', { id: family, environment: 'dev' }))
  await page.getByText('No models in Dev', { exact: true }).waitFor()
  await inspect('unbound-family')
  await page.getByRole('link', { name: 'All environments', exact: true }).click()
  await page.waitForURL(root + '/' + href('family', { id: family }))
  await page.locator('.wb-model-table').getByText(unbound.name, { exact: true }).waitFor()
  assert.equal(await page.locator('.wb-model-table tbody tr').count(), 1)
  ok('Family search, encoded name, empty environment and recovery to the same family')
  assert.deepEqual(evidence.errors, [])
  assert.deepEqual(evidence.violations, [])
} finally {
  if (output) await writeFile(join(output, 'interactions.json'), JSON.stringify(evidence, null, 2))
  await browser?.close()
  server.close()
  server.closeAllConnections()
}
