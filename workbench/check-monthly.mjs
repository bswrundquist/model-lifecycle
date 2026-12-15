// Verify only the installed synthetic Dev aggregate, including server-side scope
// checks. Block all other POSTs, including commands and configuration writes.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { AxeBuilder } from '@axe-core/playwright'
import { connectDesktop } from './desktop.ts'
import { loopback } from '../server/workbench/desktop.ts'
import { contracts } from '../server/workbench/schemas.ts'
import { href } from '../src/workbench/navigation.ts'
import { fileUri } from '../src/monthlyReports.ts'

const port = Number(process.env.WB_CHECK_PORT || 4389)
const output = process.env.WB_QUALITY_SCREENSHOTS
if (output) await mkdir(output, { recursive: true, mode: 0o700 })
const root = loopback(port)
const endpoint = root + '/api/wb/monthly-report'
const { server, launch } = await connectDesktop(port)
server.listen(port, '127.0.0.1')
await once(server, 'listening')
let browser
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const page = await context.newPage()
  page.setDefaultTimeout(20000)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (value) => {
          window.copiedText = value
        },
      },
    })
  })
  const summary = { views: [], reads: 0, actions: [], errors: [], server: {}, recovered: false }
  page.on('pageerror', (err) => summary.errors.push(err.name))
  let offline = false
  await page.route('**/api/wb/**', async (route) => {
    const req = route.request()
    if (req.method() === 'GET') return route.continue()
    if (req.method() === 'POST' && req.url() === endpoint) {
      if (offline) return route.abort('connectionfailed')
      summary.reads++
      return route.continue()
    }
    if (
      req.method() === 'POST' &&
      req.url() === root + '/api/wb/export' &&
      req.postDataJSON().type === 'monthly-report'
    ) {
      summary.actions.push(req.postDataJSON().action)
      return route.continue()
    }
    summary.errors.push('Unexpected transaction')
    await route.abort()
  })
  const wait = (url) => page.waitForResponse((res) => res.url() === url)
  const initial = wait(root + '/api/wb/state')
  await page.goto(launch)
  const state = await (await initial).json()
  assert.equal(state.mode, 'cloud')
  const scope = { model: 'admission', environment: 'dev' }
  const ref = state.monthlyReports?.find(
    (r) => r.model === scope.model && r.environment === scope.environment && r.id === 'encounters',
  )
  assert.equal(ref?.dataProject, 'ml-lifecycle-dev')
  assert.equal(
    state.datasets.find((d) => d.model === scope.model && d.environment === scope.environment)?.sensitivity,
    'synthetic',
  )
  const link = (name) => page.getByRole('link', { name, exact: true })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const reportLoaded = async () => page.getByText('Report verified', { exact: true }).waitFor()
  const source = root + '/' + href('source', scope)
  await page.goto(source)
  await link('Monthly feeds').waitFor()
  const first = wait(endpoint)
  await link('Monthly feeds').click()
  const response = await first
  assert.equal(response.status(), 200)
  assert.match(response.headers()['cache-control'], /no-store/)
  const report = await response.json()
  assert.equal(report.sensitivity, 'synthetic')
  assert.equal(report.months[0].month, '2025-12')
  assert.ok(report.months.length >= 12)
  const november = report.months.find((m) => m.month === '2026-11')
  assert.equal(november.files.encounters.rows, 1071)
  assert.equal(november.activePatients, 489)
  await reportLoaded()
  const picker = page.getByLabel('Delivery month', { exact: true })
  const volume = page.getByLabel('Volume by feed', { exact: true })
  const chart = page.locator('.wb-month-chart')
  await picker.selectOption('2026-11')
  await chart.getByRole('link', { name: 'Nov 2026 · 1,071 rows' }).waitFor()
  assert.equal(await chart.locator('a').count(), 12)
  const priorReads = summary.reads
  const inspect = async (name, width) => {
    await page.evaluate(async () => {
      await document.fonts.ready
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    })
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth > innerWidth ||
        [...document.querySelectorAll('.wb-month-rail,.wb-month-file,.wb-month-line')].some(
          (el) => el.clientWidth && el.scrollWidth > el.clientWidth + 2,
        ),
    )
    const checks = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze()
    const violations = checks.violations.map((v) => [v.id, v.nodes.map((n) => n.target)])
    const view = { name, width, overflow, violations }
    summary.views.push(view)
    if (violations.length || overflow) console.log(JSON.stringify(view))
    if (output) await page.screenshot({ path: join(output, name + '-' + width + '.png') })
  }
  for (const width of [1366, 1024, 768, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 768 })
    await page.evaluate(() => window.scrollTo(0, 0))
    await inspect('monthly', width)
    await page.locator('.wb-month-checks').evaluate((el) => el.scrollIntoView({ block: 'center' }))
    if (output) await page.screenshot({ path: join(output, 'checks-' + width + '.png') })
  }
  await link('Previous month').click()
  await page.waitForFunction(
    () => document.querySelector('[aria-label="Delivery month"]').value === '2026-10',
  )
  await link('Next month').click()
  await page.waitForURL(/month=2026-11/)
  await chart.locator('a').first().focus()
  await page.keyboard.press('Enter')
  await page.waitForURL(/month=2025-12/)
  await page.getByText('First published month', { exact: true }).waitFor()
  await picker.selectOption('2026-01')
  await volume.selectOption('labs')
  await page.waitForURL(/month=2026-01&feed=labs/)
  assert.equal(summary.reads, priorReads)
  await page.reload()
  await reportLoaded()
  assert.equal(await picker.inputValue(), '2026-01')
  assert.equal(await volume.inputValue(), 'labs')
  const january = report.months[1]
  assert.equal(
    await chart.locator('[aria-current=date]').getAttribute('aria-label'),
    'Jan 2026 · ' + january.files.labs.rows.toLocaleString('en-US') + ' rows',
  )
  const file = page
    .locator('details')
    .filter({ has: page.locator('summary .wb-month-file').filter({ hasText: 'Lab results' }) })
  await file.locator('summary').click()
  assert.ok((await file.innerText()).includes(january.files.labs.generation))
  assert.ok((await file.innerText()).includes(january.files.labs.sha256))
  await button('Copy labs file URI').click()
  assert.equal(await page.evaluate(() => window.copiedText), fileUri(ref, january, 'labs'))
  for (const width of [390, 1366]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 768 })
    await file.evaluate((el) => el.scrollIntoView({ block: 'center' }))
    await inspect('file', width)
  }
  const download = page.waitForEvent('download')
  await button('Download JSON').click()
  const saved = await download
  assert.equal(saved.suggestedFilename(), 'admission-dev-monthly-report-encounters-v1.json')
  const doc = JSON.parse(await readFile(await saved.path(), 'utf8'))
  await saved.delete()
  assert.equal(contracts['monthly-report'].safeParse(doc).success, true)
  assert.equal(doc.provenance.revision, ref.sha256)
  assert.deepEqual(doc.value.report, report)
  assert.deepEqual(doc.value.registration, ref)
  assert.doesNotMatch(
    JSON.stringify(doc),
    /"(?:patient_id|encounter_id|predictions|credentials|token)"|X-Goog-Signature|Bearer /i,
  )
  await button('Copy JSON').click()
  await page.waitForFunction(() => window.copiedText?.startsWith('{'))
  assert.deepEqual(JSON.parse(await page.evaluate(() => window.copiedText)), doc)
  assert.deepEqual(summary.actions, ['download', 'copy'])
  const query = { ...scope, id: ref.id, sha256: ref.sha256 }
  for (const [key, body, status] of [
    ['unknownUri', { ...query, uri: ref.uri }, 400],
    ['changedDigest', { ...query, sha256: '0'.repeat(64) }, 409],
    ['otherEnvironment', { ...query, environment: 'qa' }, 404],
  ]) {
    const result = await page.evaluate(
      async (body) =>
        (
          await fetch('/api/wb/monthly-report', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          })
        ).status,
      body,
    )
    assert.equal(result, status)
    summary.server[key] = result
  }
  await page.goto(source + '&filter=monthly&month=2022-07')
  await link('Open the latest month').click()
  await reportLoaded()
  assert.equal(await picker.inputValue(), report.months.at(-1).month)
  await link('Published snapshots').click()
  await page.getByPlaceholder('Search publishers or files').waitFor()
  offline = true
  await link('Monthly feeds').click()
  await button('Retry report').waitFor()
  offline = false
  await button('Retry report').click()
  await reportLoaded()
  summary.recovered = true
  if (output) {
    await writeFile(join(output, 'monthly.json'), JSON.stringify(summary, null, 2) + '\n')
    await writeFile(join(output, 'synthetic-dev-report.json'), JSON.stringify(doc, null, 2) + '\n')
  }
  assert.deepEqual(summary.errors, [])
  assert.ok(summary.views.every((v) => !v.overflow && !v.violations.length))
  console.log(
    'Monthly feeds verified in Chrome across four sizes. Keyboard, deep link, six scans, exact export, scope checks and read recovery passed.',
  )
} finally {
  await browser?.close()
  server.close()
  server.closeAllConnections()
}
