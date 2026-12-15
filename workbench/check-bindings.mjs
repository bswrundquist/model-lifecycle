// Uses real GCP dashboard metadata and the validation-only configuration preview.
// No configuration commit or command is permitted from this browser.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { AxeBuilder } from '@axe-core/playwright'
import { connectDesktop } from './desktop.ts'
import { loopback } from '../server/workbench/desktop.ts'
import { href } from '../src/workbench/navigation.ts'

const port = Number(process.env.WB_CHECK_PORT || 4388)
const root = loopback(port)
const output = process.env.WB_QUALITY_SCREENSHOTS
if (output) await mkdir(output, { recursive: true, mode: 0o700 })
const { server, launch } = await connectDesktop(port)
server.listen(port, '127.0.0.1')
await once(server, 'listening')
const result = { views: [], errors: [], previews: 0 }
let browser
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const context = await browser.newContext()
  const page = await context.newPage()
  page.setDefaultTimeout(16000)
  page.on('pageerror', (e) => result.errors.push(e.name))
  await page.route('**/api/wb/**', async (route) => {
    const req = route.request()
    if (req.method() === 'GET') return route.continue()
    if (req.method() === 'POST' && req.url() === root + '/api/wb/preview') {
      result.previews++
      return route.continue()
    }
    result.errors.push('Unexpected transaction')
    await route.abort()
  })
  const initial = page.waitForResponse((r) => r.url() === root + '/api/wb/state')
  await page.goto(launch)
  const state = await (await initial).json()
  const scope = { model: 'admission', environment: 'dev' }
  const binding = state.bindings.find((b) => b.model === scope.model && b.environment === scope.environment)
  const dataset = state.datasets.find((d) => d.id === binding?.dataset)
  assert.equal(state.mode, 'cloud')
  assert.equal(state.catalog.project, 'foundation-main-42jk')
  assert.equal(dataset?.sensitivity, 'synthetic')
  const inherited =
    state.profiles.find((p) => p.id === scope.environment).settings.budget ?? state.defaults.budget
  const originalBudget = binding.settings.budget ?? inherited
  const newBudget = originalBudget === 2 ? 3 : 2
  const dialog = page.getByRole('dialog')
  const button = (name) => page.getByRole('button', { name, exact: true })
  const field = (name) => dialog.getByLabel(name, { exact: true })
  const inspect = async (step, width) => {
    await dialog.waitFor()
    await page.evaluate(async () => {
      await document.fonts.ready
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    })
    const issues = await dialog.evaluate((el) => {
      const tables = [...el.querySelectorAll('.wb-table')].filter(
        (t) => t.clientWidth && t.scrollWidth > t.clientWidth + 1,
      ).length
      return {
        overflow:
          el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > window.innerWidth + 1,
        tables,
      }
    })
    const report = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze()
    const violations = report.violations.map((v) => [v.id, v.nodes.map((n) => n.target)])
    if (output) await page.screenshot({ path: join(output, step + '-' + width + '.png') })
    const view = { step, width, ...issues, violations }
    result.views.push(view)
    if (issues.overflow || issues.tables || violations.length) console.log(JSON.stringify(view))
  }
  await page.goto(root + '/' + href('resources', scope))
  for (const width of [1366, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 768 })
    await button('Configure binding').click()
    assert.equal(await field('Approved dataset').inputValue(), binding.dataset)
    assert.equal(await field('Training pipeline').inputValue(), binding.pipeline)
    const budget = dialog.getByRole('spinbutton', { name: 'Trial budget', exact: true })
    assert.equal(await budget.inputValue(), String(binding.settings.budget ?? ''))
    assert.equal(await budget.getAttribute('placeholder'), String(inherited))
    await inspect('binding', width)
    await budget.fill(String(newBudget))
    await button('Quality and approvals').click()
    await inspect('policy', width)
    const quality = field('Minimum quality')
    const before = await quality.inputValue()
    await field('Primary metric').selectOption('log_loss')
    assert.equal(await field('Maximum error').inputValue(), '')
    assert.equal(await field('Better scores').inputValue(), 'minimize')
    await button('Preview changes').click()
    assert.ok(await field('Maximum error').evaluate((el) => el.validity.valueMissing))
    await field('Primary metric').selectOption(binding.policy.metric)
    await quality.fill(before)
    const training = dialog.getByRole('checkbox', { name: 'Before training', exact: true })
    const checked = await training.isChecked()
    await training.setChecked(!checked)
    await button('Back to binding').click()
    assert.equal(await budget.inputValue(), String(newBudget))
    await button('Quality and approvals').click()
    assert.equal(await training.isChecked(), !checked)
    const read = page.waitForResponse((r) => r.url() === root + '/api/wb/preview')
    await button('Preview changes').click()
    const response = await read
    assert.equal(response.status(), 200)
    const preview = await response.json()
    assert.deepEqual(preview.unresolved, [])
    assert.ok(preview.affected.includes(scope.model))
    const proposal = response.request().postDataJSON().config.bindings[0]
    assert.equal(proposal.revision, binding.revision)
    assert.deepEqual(proposal.settings, { ...binding.settings, budget: newBudget })
    assert.equal(proposal.policy.approvals.includes('training'), !checked)
    await button('Apply changes').waitFor()
    assert.ok(await button('Apply changes').isEnabled())
    assert.equal(await dialog.locator('tbody tr').filter({ hasText: 'settings / budget' }).count(), 1)
    assert.equal(await dialog.locator('tbody tr').filter({ hasText: 'policy / approvals' }).count(), 1)
    await inspect('review', width)
    await button('Back to policy').click()
    assert.equal(await training.isChecked(), !checked)
    await button('Back to binding').click()
    await budget.fill('')
    assert.equal(await budget.getAttribute('placeholder'), String(inherited))
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    console.log('Reviewed binding, rule and role changes without applying at', width)
  }
  const after = await (await page.request.get(root + '/api/wb/state')).json()
  assert.ok(after.bindings.some((b) => b.id === binding.id && b.revision === binding.revision))
  if (output) await writeFile(join(output, 'bindings.json'), JSON.stringify(result, null, 2))
  assert.deepEqual(result.errors, [])
  assert.equal(result.previews, 2)
  assert.ok(!result.views.some((v) => v.violations.length || v.tables || v.overflow))
  console.log('Two live previews, six accessibility scans and zero configuration writes.')
} finally {
  await browser?.close()
  server.close()
  server.closeAllConnections()
}
