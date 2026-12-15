// Use a separate port and browser profile. The ordinary dashboard stays open.
// Reads GCP metadata and requests a Dev training review. Never submits a fit.
import { chromium } from 'playwright'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { loopback } from '../server/workbench/desktop.ts'
import { contracts } from '../server/workbench/schemas.ts'
import { href } from '../src/workbench/navigation.ts'

const port = Number(process.env.WB_CHECK_PORT || 4381)
const origin = loopback(port)
// Also exercise a trusted extracted package with its own assets, launcher and registration.
const dir = process.argv[2]
const { connectDesktop } = dir
  ? await import(pathToFileURL(resolve(dir, 'server/workbench/desktop.mjs')).href)
  : await import('./desktop.ts')
const { server, launch } = await connectDesktop(port)
server.listen(port, '127.0.0.1')
await once(server, 'listening')
let browser
try {
  assert.equal((await fetch(origin + '/api/wb/state')).status, 401)
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const initial = page.waitForResponse((r) => r.url().endsWith('/api/wb/state'))
  await page.goto(launch)
  const reply = await initial
  assert.equal(reply.status(), 200)
  const state = await reply.json()
  assert.equal(state.mode, 'cloud')
  assert.match(state.actor, /^accounts\.google\.com:\d+$/)
  assert.equal(state.catalog.project, 'foundation-main-42jk')
  assert.equal(state.catalog.dataset, 'lifecycle')
  assert.ok(state.models.some((m) => m.id === 'admission'))
  assert.equal(page.url(), origin + '/')
  console.log(
    state.mode,
    state.catalog.project,
    state.models.map((m) => m.id),
    state.sync,
  )
  await page.getByText('View permissions').click()
  await page.getByText('Google Cloud CLI and IAP').waitFor()
  await page.getByText('Vertex AI', { exact: true }).waitFor()
  await page.getByText('Firestore', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  const status = await page.evaluate(async () => (await fetch('/api/wb/history?limit=2')).status)
  assert.equal(status, 200)
  const link = (name) => page.getByRole('link', { name, exact: true })
  const pageLink = (name) =>
    page.getByRole('navigation', { name: 'Workbench' }).getByRole('link', { name, exact: true })
  const shot = async (name) => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    if (process.env.WB_DATA_SCREENSHOTS)
      await page.screenshot({ path: process.env.WB_DATA_SCREENSHOTS + '/' + name + '.png', fullPage: true })
  }
  await pageLink('Data').click()
  await page.locator('.wb-data-table tbody tr').first().waitFor()
  assert.equal(await page.locator('.wb-data-table tbody tr').count(), state.datasets.length)
  await shot('datasets')
  await page.getByPlaceholder('Search datasets or features').fill('no-such-dataset')
  await page.getByRole('button', { name: 'Clear search' }).click()
  await page.locator('#wb-model').selectOption('admission')
  await page.waitForURL(/data.*model=admission/)
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.getByRole('button', { name: 'Register dataset' }).click()
  const dialog = page.getByRole('dialog')
  assert.equal(await dialog.getByLabel('Environment', { exact: true }).inputValue(), 'dev')
  await page.keyboard.press('Escape')
  await link('Saved splits').click()
  await page.reload()
  await page.getByRole('navigation', { name: 'Data sections' }).waitFor()
  assert.equal(await link('Saved splits').getAttribute('aria-current'), 'page')
  await link('Evaluation versions').click()
  await pageLink('Models').click()
  await link('Model verification').click()
  await link('Decision history').click()
  const member = state.models.find((m) => m.id === 'admission')
  assert.ok(member.family)
  const family = { environment: 'dev', id: member.family }
  await pageLink('Model families').click()
  await page.waitForURL(url => url.hash === href('family', { environment: 'dev' }))
  const search = page.getByPlaceholder('Search families or models')
  await search.waitFor()
  assert.equal(await page.locator('#wb-model').inputValue(), '')
  await shot('families')
  await search.fill('no-such-family')
  await page.getByText('No matching families', { exact: true }).waitFor()
  await search.fill(member.name)
  await link('View family ' + member.family).click()
  await page.waitForURL(url => url.hash === href('family', family))
  const filter = page.getByRole('combobox', { name: 'Environment filter' })
  await filter.selectOption('')
  await page.waitForURL(url => url.hash === href('family', { id: member.family }))
  await page.reload()
  await page.locator('.wb-model-table tbody tr').first().waitFor()
  assert.equal(
    await page.locator('.wb-model-table tbody tr').count(),
    state.models.filter((m) => m.family === member.family).length,
  )
  await shot('family')
  await filter.selectOption('dev')
  await page.waitForURL(url => url.hash === href('family', family))
  await page.locator('.wb-model-link').filter({ hasText: member.name }).click()
  await link(member.family).click()
  await page.waitForURL(url => url.hash === href('family', family))
  await page.goto(origin + '/' + href('family', { model: member.id, environment: 'dev' }))
  await page.reload()
  await page.getByRole('heading', { name: member.family, exact: true }).waitFor()
  assert.equal(await page.locator('#wb-model').inputValue(), '')
  await page.locator('#wb-model').selectOption(member.id)
  await page.waitForURL(/overview.*model=admission/)
  await pageLink('Source Data').click()
  await shot('sources')
  const dataset = state.datasets.find((d) => d.model === 'admission' && d.environment === 'dev')
  assert.ok(dataset)
  const invalid = await page.evaluate(async (d) => {
    const post = async (body) =>
      (
        await fetch('/api/wb/source', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).status
    const query = { model: d.model, environment: d.environment, id: d.id, revision: d.revision }
    return [
      await post({ ...query, revision: d.revision + 1 }),
      await post({ ...query, uri: 'gs://unregistered' }),
    ]
  }, dataset)
  assert.deepEqual(invalid, [409, 400])
  const inspected = page.waitForResponse((r) => r.url().endsWith('/api/wb/source'), { timeout: 120000 })
  await link('Inspect source').first().click()
  const source = await inspected
  const metadata = await source.json()
  assert.equal(source.status(), 200, metadata.error)
  assert.ok(metadata.shards.length > 0 && metadata.shards.every((s) => /#\d+$/.test(s.uri)))
  assert.ok(metadata.schema[dataset.target] && !metadata.predictions)
  await page.getByText('Manifests verified').waitFor()
  await shot('manifest')
  const dictionary = page.locator('.wb-dictionary tbody tr')
  assert.equal(await dictionary.count(), Object.keys(metadata.schema).length)
  await page.getByLabel('Column role', { exact: true }).selectOption('Approved feature')
  assert.equal(await dictionary.count(), dataset.features.length)
  await page.getByPlaceholder('Search columns or data types').fill('no-such-column')
  await page.getByText('No columns match these filters.').waitFor()
  await page.getByRole('button', { name: 'Clear filters', exact: true }).click()
  await page.getByLabel('Column role', { exact: true }).selectOption('Target')
  assert.equal(await dictionary.count(), 1)
  assert.ok((await dictionary.innerText()).includes(dataset.target))
  const metadataPanel = page.locator('details.wb-json').filter({ hasText: 'Verified publication JSON' })
  await metadataPanel.locator('summary').click()
  const exportFile = page.waitForEvent('download')
  await metadataPanel.getByRole('button', { name: 'Download JSON' }).click()
  const download = await exportFile
  const document = JSON.parse(await readFile(await download.path(), 'utf8'))
  await download.delete()
  assert.equal(contracts['source-manifest'].safeParse(document).success, true)
  assert.equal(document.provenance.revision, dataset.revision)
  assert.deepEqual(document.value.manifest.shards, metadata.shards)
  assert.deepEqual(document.value.dataset, dataset)
  assert.ok(!document.value.manifest.predictions)
  console.log('Column roles, search, source schema and ordered file pins verified.')
  await link('View dataset').click()
  await page.setViewportSize({ width: 1440, height: 900 })
  await shot('publication')
  await link('Train with this dataset').click()
  assert.equal(await page.getByLabel('Approved dataset').inputValue(), dataset.id)
  console.log('Data, sources, versions, family, permissions and input selection verified.')
  if (process.env.WB_DATA_ONLY) {
    console.log('No preflight or training requested.')
  } else {
    const review = page.waitForResponse((r) => r.url().endsWith('/api/wb/preflight'), { timeout: 180000 })
    await page.getByRole('button', { name: 'Review training' }).click()
    const response = await review
    const result = await response.json()
    console.log(
      'Dev preflight',
      response.status(),
      result.ready,
      result.checks?.map((c) => [c.name, c.status]),
    )
    if (!result.ready) console.log(result.checks?.find((c) => c.status === 'failed')?.detail ?? result.error)
    assert.equal(result.ready, true)
    assert.equal(result.checks.find((check) => check.name === 'Vertex metadata store')?.status, 'verified')
    assert.equal(result.checks.find((check) => check.name === 'Runtime permissions')?.status, 'not checked')
    await page.getByText('Ready for submission').first().waitFor()
    if (process.env.WB_REVIEW_SCREENSHOT) await page.screenshot({ path: process.env.WB_REVIEW_SCREENSHOT })
    assert.equal(
      await page
        .locator('section')
        .filter({ has: page.getByRole('heading', { name: 'Split assignment' }) })
        .locator('tbody tr')
        .count(),
      5,
    )
    console.log('Browser verified. No training submitted.')
  }
} finally {
  await browser?.close()
  server.close()
  server.closeAllConnections()
}
