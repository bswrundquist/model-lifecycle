// Read-only on the live deployment. Run after npm run build, with gcloud and Chrome.
// No development store, artifacts or training needed. Screenshots are opt-in.
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { AxeBuilder } from '@axe-core/playwright'
import { connectDesktop } from './desktop.ts'
import { loopback } from '../server/workbench/desktop.ts'
import { href } from '../src/workbench/navigation.ts'
const port = Number(process.env.WB_CHECK_PORT || 4383)
const origin = loopback(port)
const dir = process.env.WB_QUALITY_SCREENSHOTS
if (dir) await mkdir(dir, { recursive: true, mode: 0o700 })
const { server, launch } = await connectDesktop(port)
server.listen(port, '127.0.0.1')
await once(server, 'listening')
let browser
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const context = await browser.newContext()
  const page = await context.newPage()
  const errors = []
  const results = []
  page.on('pageerror', (e) => errors.push(e.name + ': ' + e.message.slice(0, 180)))
  await page.route('**/api/wb/**', async (route) => {
    if (route.request().method() === 'GET') return route.continue()
    errors.push('Unexpected transaction requested')
    await route.abort()
  })
  const start = page.waitForResponse((r) => r.url() === origin + '/api/wb/state')
  await page.goto(launch)
  const state = await (await start).json()
  assert.equal(state.mode, 'cloud')
  assert.equal(state.catalog.project, 'foundation-main-42jk')
  const scope = { model: 'admission', environment: 'dev' }
  const views = [
    ['portfolio'],
    ['family', {}, 'families'],
    ['overview', scope],
    ['models'],
    ['data'],
    ['source'],
    ['data', { ...scope, filter: 'splits' }, 'splits'],
    ['data', { ...scope, filter: 'evaluation' }, 'evaluation'],
    ['data', { ...scope, id: 'admission--dev' }, 'dataset'],
    ['train', scope],
    ['runs'],
    ['promotions'],
    ['pipelines'],
    ['resources', scope],
    ['family', scope],
    ['run', { ...scope, id: 'not-an-id' }, 'unavailable'],
    ['resources', { filter: 'new-model' }, 'registration'],
  ]
  const candidates = state.runs.filter((r) => r.model === scope.model && r.environment === scope.environment)
  for (const [name, run] of [
    ['run', candidates[0]],
    ['failed', candidates.find((r) => r.execution === 'failed')],
    ['issued', candidates.find((r) => r.handoff)],
    [
      'eligible',
      state.runs.find(
        (r) => r.evaluation === 'eligible' && !r.accepted && r.environment === scope.environment,
      ),
    ],
  ]) {
    if (run) views.push(['run', { model: run.model, environment: run.environment, id: run.id }, name])
  }
  for (const environment of ['qa', 'prod']) {
    const result = state.runs.find(
      (r) =>
        r.model === scope.model &&
        r.environment === environment &&
        r.handoff &&
        r.request.sourceRunId &&
        r.resolved.dataset.sensitivity === 'synthetic',
    )
    if (!result) continue
    const target = { model: scope.model, environment }
    for (const page of ['overview', 'data', 'promotions'])
      views.push([page, target, environment + '-' + page])
    views.push(['run', { ...target, id: result.id }, environment + '-issued'])
  }
  for (const [width, height] of [
    [1366, 768],
    [1024, 768],
    [390, 844],
    [1440, 900],
  ]) {
    await page.setViewportSize({ width, height })
    for (const [section, params, name = section] of views) {
      const hash = href(section, params)
      await page.goto(origin + '/' + hash)
      await page.waitForSelector('#main-content')
      await page.evaluate(async () => {
        await document.fonts.ready
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      })
      const layout = await page.evaluate(() => {
        const main = document.querySelector('#main-content')
        const overflow = document.documentElement.scrollWidth > innerWidth + 1
        const tables = [...main.querySelectorAll('.wb-table')].filter(
          (t) => t.clientWidth && t.scrollWidth > t.clientWidth + 2,
        ).length
        const heading = main.querySelector('h1')?.textContent || ''
        return { overflow, tables, heading: !!heading }
      })
      const violations = []
      if (width === 1366 || width === 390) {
        const report = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
          .analyze()
        for (const v of report.violations)
          violations.push({
            rule: v.id,
            impact: v.impact,
            targets: v.nodes.slice(0, 4).map((n) => n.target.join(' ')),
          })
      }
      if (dir && [1366, 390].includes(width))
        await page.screenshot({ path: join(dir, name + '-' + width + '.png') })
      const result = { name, width, ...layout, violations }
      results.push(result)
      if (layout.overflow || layout.tables || !layout.heading || violations.length)
        console.log(JSON.stringify(result))
    }
  }
  if (dir) await writeFile(join(dir, 'quality.json'), JSON.stringify({ results, errors }, null, 2))
  console.log(
    results.length,
    'layout checks;',
    results.filter((i) => [1366, 390].includes(i.width)).length,
    'axe scans;',
    errors.length,
    'page errors',
  )
  assert.deepEqual(errors, [])
  assert.ok(
    !results.some((r) => r.overflow || r.tables || !r.heading || r.violations.length),
    'Review the failures above.',
  )
} finally {
  await browser?.close()
  server.close()
  server.closeAllConnections()
}
