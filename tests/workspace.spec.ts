import { test, expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'

const dialog = (page: Page) => page.getByRole('dialog')
async function nav(page: Page, name: string) {
  const nav = page.getByRole('navigation', { name: 'Main navigation' })
  if (['Experiments', 'Search Spaces'].includes(name)) {
    await nav.getByRole('button', { name: 'Project Settings', exact: true }).click()
    await page.getByText('Historical training evidence', { exact: true }).click()
    await page.getByRole('button', { name, exact: true }).click()
  } else if (name === 'Decision history' || name === 'All saved versions') {
    await nav.getByRole('button', { name: 'Models', exact: true }).click()
    await page.getByRole('navigation', { name: 'Model views' }).getByRole('button', { name }).click()
  } else {
    await nav.getByRole('button', { name, exact: true }).click()
  }
}
const close = (page: Page) =>
  dialog(page).getByRole('button', { name: 'Close dialog', exact: true }).click()
async function submitDefaultChallenger(page: Page) {
  await page.getByRole('button', { name: 'Submit Challenger', exact: true }).first().click()
  await dialog(page).getByRole('button', { name: 'Submit for evaluation', exact: true }).click()
  await expect(dialog(page)).toContainText('Held-out Evaluation')
  await page.clock.runFor(6000)
}
test.beforeEach(async ({ page, context }) => {
  // Browser regression tests have their own workspace and never access a developer's cloud account.
  await context.route('**/api/dataset-snapshots*', route => route.fulfill({ json: { receipts: [], next: 0, more: false } }))
  await context.route('**/api/vertex/challengers*', route => route.fulfill({ json: {
    connection: { project: 'ml-lifecycle-shared', region: 'us-central1', modelProject: 'hospitalization-30d',
      runner: 'test-runner', root: 'gs://workspace-test/outputs/' }, runs: [], checkedAt: Date.now(),
  }}))
  await page.clock.install({ time: new Date('2026-12-04T19:00:00Z') })
  const { makeSeed } = await import('../src/domain/seed')
  await page.addInitScript((seed) => {
    if (!localStorage.getItem('model-lifecycle.demo.v3'))
      localStorage.setItem('model-lifecycle.demo.v3', JSON.stringify(seed))
  }, makeSeed())
  await page.goto('/?workspace=demo#/hospitalization-30d/overview')
  await expect(
    page.getByRole('heading', { level: 1, name: 'Hospitalization Risk', exact: true }),
  ).toBeVisible()
})
test('hospitalization promotion, real clipboard/download, external reevaluation and duplicate delivery', async ({
  page,
}) => {
  await expect(page.locator('.hero-score')).toContainText('0.800')
  await submitDefaultChallenger(page)
  await expect(dialog(page)).toContainText('The improvement of 0.012')
  await close(page)
  await nav(page, 'Overview')
  await expect(page.locator('.hero-score')).toContainText('0.812')
  await page.getByRole('button', { name: 'Copy Champion Info', exact: true }).click()
  await dialog(page).getByRole('button', { name: 'Copy JSON', exact: true }).click()
  const handoff = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))
  expect(handoff.selection.score).toBe(0.812)
  expect(handoff.pipeline_model_version_id).toBe('hospitalization-30d-promotion-v1')
  expect(handoff).not.toHaveProperty('trial_id')
  expect(handoff).not.toHaveProperty('experiment_id')
  await dialog(page).getByRole('button', { name: 'Copy GCS URI', exact: true }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(handoff.artifacts.model_uri)
  const downloadEvent = page.waitForEvent('download')
  await dialog(page).getByRole('button', { name: 'Download JSON', exact: true }).click()
  const download = await downloadEvent,
    file = await download.path()
  expect(JSON.parse(await readFile(file!, 'utf8'))).toEqual(handoff)
  await close(page)
  await page.getByRole('button', { name: 'Demo scenarios', exact: true }).click()
  await dialog(page)
    .getByRole('button', { name: /External reevaluation/ })
    .click()
  await dialog(page).getByRole('button', { name: 'Pipeline JSON', exact: true }).click()
  const payload = await dialog(page)
    .getByLabel('Challenger report (JSON)', { exact: false })
    .inputValue()
  await dialog(page).getByRole('button', { name: 'Submit for evaluation', exact: true }).click()
  await expect(dialog(page).locator('.job-card')).toHaveCount(2)
  await page.clock.runFor(6000)
  await expect(dialog(page)).toContainText(
    'The improvement of 0.006 falls below the required 0.010 absolute',
  )
  await dialog(page).getByRole('button', { name: 'Inspect decision evidence' }).click()
  await expect(dialog(page)).toContainText('previously scored 0.812')
  await expect(dialog(page)).toContainText('0.818 result on Holdout v2')
  await close(page)
  await nav(page, 'Models')
  await page.getByRole('button', { name: 'Submit Challenger', exact: true }).click()
  await dialog(page).getByRole('button', { name: 'Pipeline JSON', exact: true }).click()
  await dialog(page).getByLabel('Challenger report (JSON)', { exact: false }).fill(payload)
  await dialog(page).getByRole('button', { name: 'Submit for evaluation', exact: true }).click()
  await close(page)
  await expect(
    page.locator('.table-title').filter({ hasText: 'Hospitalization Risk recalibration' }),
  ).toHaveCount(1)
  await page.reload()
  await nav(page, 'Overview')
  await expect(page.locator('.hero-score')).toContainText('0.812')
})
test('temporal promotion, inspect windows, compare evidence, archive and restore', async ({ page }) => {
  await page.getByRole('button', { name: 'Select model project' }).click()
  await page.getByRole('menuitem', { name: 'Treatment Volume' }).click()
  await expect(page.locator('.hero-score')).toContainText('10.0')
  await submitDefaultChallenger(page)
  await expect(dialog(page)).toContainText('The improvement of 0.3 meets the required 0.2 absolute')
  await dialog(page).getByRole('button', { name: 'Inspect decision evidence' }).click()
  await dialog(page).getByRole('button', { name: 'Compare decision models' }).click()
  await expect(dialog(page).locator('.comparison-table')).toContainText('Time series')
  await close(page)
  await nav(page, 'Overview')
  await page.getByRole('button', { name: 'Copy Champion Info', exact: true }).click()
  await expect(dialog(page).locator('pre')).toContainText('"score": 9.7')
  await close(page)
  await nav(page, 'Data')
  await page.getByRole('button', { name: 'Saved splits', exact: true }).click()
  await page.locator('.table-title').first().click()
  await expect(dialog(page)).toContainText('also occur in earlier windows')
  await close(page)
  await nav(page, 'Experiments')
  await page.getByRole('button', { name: 'Short-window pilot', exact: true }).click()
  await dialog(page).getByRole('button', { name: 'Archive', exact: true }).click()
  await close(page)
  await expect(page.getByRole('button', { name: 'Short-window pilot', exact: true })).toHaveCount(0)
  await page.getByLabel('Show Archived').check()
  await page.getByRole('button', { name: 'Short-window pilot', exact: true }).click()
  await dialog(page).getByRole('button', { name: 'Restore', exact: true }).click()
  await close(page)
  await page.reload()
  await nav(page, 'Overview')
  await expect(page.locator('.hero-score')).toContainText('9.7')
})
test('register a snapshot, preview both split types, and attach the actual training assignment to a challenger', async ({
  page,
}) => {
  await nav(page, 'Data')
  await page.getByRole('button', { name: 'Register Dataset', exact: true }).click()
  await dialog(page).getByLabel('Dataset name', { exact: true }).fill('Follow-up cohort')
  await dialog(page).getByLabel('Base GCS folder').fill('gs://test-fixture/input')
  await dialog(page).getByLabel('Partition dates', { exact: true }).fill('2026-02-30')
  await dialog(page).getByRole('button', { name: 'Discover & inspect' }).click()
  await expect(dialog(page).getByRole('alert')).toContainText('calendar date')
  await dialog(page).getByLabel('Partition dates', { exact: true }).fill('2026-10-17, 2026-10-01, 2026-10-09, 2026-10-09')
  await dialog(page).getByRole('button', { name: 'Discover & inspect' }).click()
  await expect(dialog(page)).toContainText('Selected batch paths · 3')
  const downloading = page.waitForEvent('download')
  await dialog(page).getByRole('button', { name: 'Download input list' }).click()
  const file = await (await downloading).path()
  expect(JSON.parse(await readFile(file!, 'utf8'))).toEqual({
    base_uri: 'gs://test-fixture/input', dates: ['2026-10-01', '2026-10-09', '2026-10-17']
  })
  await page.clock.runFor(500)
  await dialog(page).getByRole('button', { name: 'Register Snapshot' }).click()
  await dialog(page).getByRole('button', { name: 'Create Split', exact: true }).click()
  await dialog(page).getByLabel('Split name', { exact: true }).fill('Patient seed 42')
  await dialog(page).getByLabel('Training (%)', { exact: true }).fill('90')
  await dialog(page).getByRole('button', { name: 'Preview Partitions' }).click()
  await expect(dialog(page).getByRole('alert')).toContainText('total 100%')
  await dialog(page).getByLabel('Training (%)', { exact: true }).fill('70')
  await dialog(page).getByRole('button', { name: 'Preview Partitions' }).click()
  await expect(dialog(page)).toContainText('Zero patient overlap')
  await dialog(page).getByRole('button', { name: 'Save Split Version' }).click()
  await close(page)
  await page.getByRole('button', { name: 'Follow-up cohort', exact: true }).click()
  await dialog(page).getByRole('button', { name: 'Create Split', exact: true }).click()
  await dialog(page)
    .getByRole('button', { name: /Time series split/ })
    .click()
  await dialog(page).getByLabel('Split name', { exact: true }).fill('Dated windows')
  await dialog(page).getByRole('button', { name: 'Preview Partitions' }).click()
  await expect(dialog(page)).toContainText('also occur in earlier windows')
  await dialog(page).getByRole('button', { name: 'Save Split Version' }).click()
  await close(page)
  await nav(page, 'Models')
  await page.getByRole('button', { name: 'Submit Challenger', exact: true }).click()
  await dialog(page)
    .getByLabel('Training dataset', { exact: true })
    .selectOption({ label: await dialog(page).getByRole('option', { name: /^Follow-up cohort · Definition v1/ }).innerText() })
  await dialog(page)
    .getByLabel('Training split assignment', { exact: true })
    .selectOption({ label: 'Patient seed 42 · v2' })
  await dialog(page).getByRole('button', { name: 'Submit for evaluation' }).click()
  await expect(dialog(page)).toContainText('Patient seed 42 · v2')
  await expect(dialog(page)).toContainText('Follow-up cohort · Definition v1')
  await expect(dialog(page).getByText('Trial leaderboard', { exact: true })).toHaveCount(0)
})
test('direct challenger provenance correction and worker retry preserve the incumbent', async ({
  page,
}) => {
  await page.getByRole('button', { name: 'Demo scenarios', exact: true }).click()
  await dialog(page).getByRole('button', { name: 'Missing provenance', exact: true }).click()
  await dialog(page).getByRole('button', { name: 'Submit for evaluation' }).click()
  await expect(dialog(page)).toContainText('Training provenance is unavailable')
  await expect(page.locator('.hero-score')).toContainText('0.800')
  await dialog(page).getByRole('button', { name: 'Add training lineage', exact: true }).click()
  await dialog(page).getByLabel('Training dataset', { exact: true }).selectOption({ index: 1 })
  await dialog(page).getByRole('button', { name: 'Save training lineage' }).click()
  await page.clock.runFor(6000)
  await expect(dialog(page)).toContainText('The improvement of 0.012')
  await close(page)
  await page.getByRole('button', { name: 'Demo scenarios', exact: true }).click()
  await dialog(page).getByRole('button', { name: 'Evaluation retry', exact: true }).click()
  await dialog(page).getByRole('button', { name: 'Submit for evaluation' }).click()
  await page.clock.runFor(6000)
  await expect(dialog(page)).toContainText('Simulated worker interrupted')
  await expect(page.locator('.hero-score')).toContainText('0.812')
  await dialog(page).getByRole('button', { name: 'Retry Evaluation' }).click()
  await page.clock.runFor(5000)
  await expect(dialog(page)).toContainText('Both models scored 0.812')
  await expect(dialog(page)).toContainText('Champion retained')
})
test('project creation, policy versioning, first champion and reset', async ({ page }) => {
  await page.getByRole('button', { name: 'Select model project' }).click()
  await page.getByRole('menuitem', { name: 'All Projects', exact: true }).click()
  await page.getByRole('button', { name: 'Create Project', exact: true }).click()
  await dialog(page).getByLabel('Project name', { exact: true }).fill('New cohort')
  await dialog(page).getByLabel('Prediction target').fill('new_cohort_30d')
  await dialog(page).getByRole('button', { name: 'Create Project', exact: true }).click()
  await expect(page.locator('.hero-empty')).toContainText('No champion yet')
  await nav(page, 'Project Settings')
  await page.getByLabel('Improvement rule', { exact: true }).selectOption('percentage')
  await page.getByLabel(/Minimum improvement/).fill('1.5')
  await page.getByRole('button', { name: 'Save Policy', exact: true }).click()
  await expect(page.locator('.version-chip').first()).toHaveText('v2')
  await nav(page, 'Overview')
  await submitDefaultChallenger(page)
  await expect(dialog(page)).toContainText('First champion selected')
  await close(page)
  await nav(page, 'Project Settings')
  await page.getByRole('button', { name: 'Reset Demo Data' }).click()
  await page.getByRole('button', { name: 'Confirm Reset' }).click()
  await expect(page.locator('.hero-score')).toContainText('0.800')
})
test('mobile workspace scrolls within the viewport and retains keyboard-accessible handoff', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  await page.getByRole('button', { name: 'Copy Champion Info', exact: true }).click()
  await expect(dialog(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog(page)).toHaveCount(0)
  await page.getByRole('button', { name: 'Toggle sidebar' }).click()
  await nav(page, 'Models')
  await expect(page.getByRole('heading', { name: 'Models', exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
})

test('the themed header spans the viewport and compact navigation supports the keyboard', async ({
  page,
}) => {
  const header = page.getByRole('banner')
  const toggle = page.getByRole('button', { name: 'Toggle sidebar' })
  const navigation = page.getByRole('navigation', { name: 'Main navigation' })
  await expect(header).toHaveCSS('background-color', 'rgb(24, 44, 58)')
  await expect(page.locator('.champion-card')).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await toggle.click()
  await expect(navigation.getByRole('button', { name: 'Overview', exact: true })).toBeVisible()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')

  await page.setViewportSize({ width: 320, height: 740 })
  await expect(navigation).toBeHidden()
  const masthead = await header.boundingBox()
  expect(masthead?.x).toBe(0)
  expect(masthead?.width).toBe(320)
  const brand = await header.getByText('Model Lifecycle').boundingBox()
  const demo = await header.getByText('Demo mode').boundingBox()
  expect(brand!.x + brand!.width).toBeLessThan(demo!.x)
  await toggle.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Select model project' })).toBeFocused()
  await expect(navigation.getByRole('button', { name: 'Overview', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  )
  await page.keyboard.press('Escape')
  await expect(navigation).toBeHidden()
  await expect(toggle).toBeFocused()
})

test('cloud links in settings follow the model project and persist independent pipeline and storage projects', async ({
  page,
}) => {
  await nav(page, 'Project Settings')
  const cloud = page.getByRole('region', { name: 'Google Cloud projects' })
  await cloud.getByText('Cloud links and resource IDs').click()
  await expect(cloud.getByRole('link', { name: /Open Vertex AI Pipelines/ })).toHaveAttribute(
    'href',
    'https://console.cloud.google.com/agent-platform/pipelines/runs?project=ml-lifecycle-dev',
  )
  await expect(cloud.getByRole('link', { name: /Open data bucket/ })).toHaveAttribute(
    'href',
    'https://console.cloud.google.com/storage/browser/ml-lifecycle-dev-data?project=ml-lifecycle-dev',
  )
  await page.getByLabel('Vertex AI Pipelines project ID').fill('training-west')
  await page.getByRole('textbox', { name: 'Data bucket project ID', exact: true }).fill('data-platform-prod')
  await page.getByLabel('Primary data bucket', { exact: true }).fill('gs://research-observations/')
  await page.getByRole('button', { name: 'Save Cloud Projects' }).click()
  await expect(cloud.getByRole('link', { name: /Open Cloud Storage/ })).toContainText('data-platform-prod')
  await page.reload()
  await cloud.getByText('Cloud links and resource IDs').click()
  await expect(cloud.getByRole('link', { name: /Open Vertex AI Pipelines/ })).toContainText('training-west')
  await expect(cloud.getByRole('link', { name: /Open data bucket/ })).toHaveAttribute(
    'href',
    'https://console.cloud.google.com/storage/browser/research-observations?project=data-platform-prod',
  )
  await page.getByRole('button', { name: 'Toggle sidebar' }).click()
  await expect(cloud).toBeVisible()
  await page.getByRole('button', { name: 'Select model project' }).click()
  await page.getByRole('menuitem', { name: 'Treatment Volume' }).click()
  await nav(page, 'Project Settings')
  await cloud.getByText('Cloud links and resource IDs').click()
  await expect(cloud.getByRole('link', { name: /Open Vertex AI Pipelines/ })).toContainText('ml-lifecycle-dev')
  await page.getByRole('button', { name: 'Select model project' }).click()
  await page.getByRole('menuitem', { name: 'All Projects', exact: true }).click()
  await expect(cloud).toHaveCount(0)
})

test('compact resources copy full identifiers and expose the full text when clipboard access fails', async ({ page }) => {
  await nav(page, 'Project Settings')
  const resources = page.getByRole('region', { name: 'Google Cloud projects' })
  await resources.getByText('Cloud links and resource IDs').click()
  await resources.getByLabel('Configure environment').selectOption('qa')
  for (const [label, value] of [
    ['Vertex project ID', 'ml-lifecycle-qa'],
    ['data bucket URI', 'gs://ml-lifecycle-qa-data'],
    ['artifact bucket URI', 'gs://ml-lifecycle-qa-artifacts'],
    ['BigQuery dataset', 'ml-lifecycle-qa.model_lifecycle'],
  ]) {
    await resources.getByRole('button', { name: 'Copy ' + label, exact: true }).click()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(value)
  }
  const details = resources.getByRole('button', { name: 'Resource details' })
  const dataset = resources.getByRole('link', { name: /Open BigQuery dataset/ })
  await expect(dataset).toContainText('model_lifecycle')
  await details.focus()
  await page.keyboard.press('Enter')
  await expect(details).toHaveAttribute('aria-expanded', 'true')
  await expect(dataset).toContainText('ml-lifecycle-qa.model_lifecycle')
  await expect(resources.getByRole('button', { name: 'Copy Vertex region' })).toBeVisible()
  await details.click()
  await resources.getByLabel('Configure environment').selectOption('prod')
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }))
  await resources.getByRole('button', { name: 'Copy data bucket URI', exact: true }).click()
  const fallback = resources.getByRole('textbox', { name: 'Select data bucket URI to copy manually' })
  await expect(fallback).toBeFocused()
  await expect(fallback).toHaveValue('gs://ml-lifecycle-prod-data')
  expect(await fallback.evaluate((input: HTMLInputElement) =>
    input.value.slice(input.selectionStart!, input.selectionEnd!))).toBe('gs://ml-lifecycle-prod-data')
  await resources.getByLabel('Configure environment').selectOption('dev')
  await expect(fallback).toHaveCount(0)
})

test('trial filtering, sorting, selectable model comparison, historical handoff and registry restoration', async ({
  page,
}) => {
  await nav(page, 'Experiments')
  await page.getByRole('button', { name: 'XGBoost depth sweep', exact: true }).click()
  await dialog(page).getByLabel('Trial state', { exact: true }).selectOption('completed')
  await dialog(page).getByLabel('Sort trials', { exact: true }).selectOption('Best validation')
  const checkboxes = dialog(page).getByRole('checkbox', { name: /for comparison/ })
  await checkboxes.nth(0).check()
  await checkboxes.nth(1).check()
  await dialog(page).getByRole('button', { name: 'Compare (2/4)', exact: true }).click()
  await expect(dialog(page).locator('.comparison-table')).toContainText('max_depth')
  await close(page)
  await nav(page, 'All saved versions')
  await page.getByLabel('Filter model designation').selectOption('Previous Champion')
  await page.locator('.table-title').first().click()
  const name = await dialog(page).locator('h2').first().innerText()
  await dialog(page).getByRole('button', { name: 'Historical Model Info', exact: true }).click()
  await expect(
    dialog(page).getByRole('heading', { name: 'Historical Model Info', exact: true }),
  ).toBeVisible()
  await dialog(page).getByRole('button', { name: 'Back to previous detail' }).click()
  await dialog(page).getByRole('button', { name: 'Archive Model' }).click()
  await close(page)
  await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
  await page.getByLabel('Show Archived').check()
  await page.getByRole('button', { name, exact: true }).click()
  await dialog(page).getByRole('button', { name: 'Restore', exact: true }).click()
  await close(page)
  await nav(page, 'Overview')
  await expect(page.locator('.hero-identity')).toContainText('XGBoost v1.8')
})

test('new evaluation versions can be registered and selected through ordinary project settings', async ({
  page,
}) => {
  await nav(page, 'Data')
  await page.getByRole('button', { name: 'Evaluation versions', exact: true }).click()
  await page.getByRole('button', { name: 'Create Evaluation Version', exact: true }).click()
  await dialog(page).getByLabel('Scoring version', { exact: true }).fill('scoring-v2')
  await dialog(page).getByRole('checkbox').uncheck()
  await dialog(page).getByRole('button', { name: 'Save Evaluation Version' }).click()
  await expect(dialog(page).getByRole('heading', { name: 'Holdout v2', exact: true })).toBeVisible()
  await close(page)
  await nav(page, 'Project Settings')
  await page
    .getByLabel('Active evaluation version', { exact: true })
    .selectOption({ label: 'Holdout v2 · scoring-v2' })
  await page.getByRole('button', { name: 'Save Policy', exact: true }).click()
  await nav(page, 'Overview')
  await expect(page.locator('.policy-card')).toContainText('Holdout v2')
  await expect(page.locator('.hero-version')).toContainText('Holdout v1')
  await expect(page.getByRole('heading', { name: 'No comparable decisions yet' })).toBeVisible()
})

test('historical tuning evidence remains inspectable and archiving a space preserves its original usage', async ({
  page,
}) => {
  await nav(page, 'Search Spaces')
  await page.getByRole('button', { name: 'XGBoost tree search · v1', exact: true }).click()
  await expect(dialog(page)).toContainText('max_depth')
  await expect(dialog(page)).toContainText('XGBoost depth sweep')
  await dialog(page).getByRole('button', { name: 'Archive', exact: true }).click()
  await close(page)
  await expect(page.getByRole('button', { name: 'XGBoost tree search · v1', exact: true })).toHaveCount(
    0,
  )
  await page.getByLabel('Show Archived').check()
  await page.getByRole('button', { name: 'XGBoost tree search · v1', exact: true }).click()
  await dialog(page).getByRole('button', { name: 'Restore', exact: true }).click()
  await dialog(page).getByRole('button', { name: 'XGBoost depth sweep', exact: true }).click()
  await expect(dialog(page).getByRole('heading', { name: 'Trial leaderboard' })).toBeVisible()
})
test('two tabs serialize duplicate model reports and recover open drawers after reset', async ({
  page,
  context,
}) => {
  const other = await context.newPage()
  await other.clock.install({ time: new Date('2026-12-04T19:00:00Z') })
  await other.goto('/?workspace=demo#/hospitalization-30d/overview')
  await Promise.all(
    [page, other].map(async (tab) => {
      await nav(tab, 'Models')
      await tab.getByRole('button', { name: 'Submit Challenger', exact: true }).click()
    }),
  )
  await Promise.all(
    [page, other].map((tab) =>
      dialog(tab).getByRole('button', { name: 'Submit for evaluation' }).click(),
    ),
  )
  await expect(
    dialog(other).getByRole('heading', { name: 'Hospitalization Risk candidate', exact: true }),
  ).toBeVisible()
  await page.clock.runFor(6000)
  await close(page)
  await expect(
    page.getByRole('link', { name: 'Hospitalization Risk candidate', exact: true }),
  ).toHaveCount(1)
  await nav(page, 'Decision history')
  await expect(page.locator('.history-row').filter({ hasText: '0.812' })).toHaveCount(1)
  await nav(page, 'Project Settings')
  await page.getByRole('button', { name: 'Reset Demo Data' }).click()
  await page.getByRole('button', { name: 'Confirm Reset' }).click()
  await expect(dialog(other)).toHaveCount(0)
  await expect(other.getByRole('heading', { name: 'Models', exact: true })).toBeVisible()
  await expect(
    other.getByRole('link', { name: 'Hospitalization Risk candidate', exact: true }),
  ).toHaveCount(0)
})
test('a pipeline report file works without trials, exposes the schema, and rejects a promotion claim', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.getByRole('button', { name: 'New Experiment', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Submit Challenger', exact: true }).click()
  await dialog(page).getByRole('button', { name: 'Pipeline JSON', exact: true }).click()
  const report = JSON.parse(
    await dialog(page).getByLabel('Challenger report (JSON)', { exact: true }).inputValue(),
  )
  const started = page.waitForEvent('download')
  await dialog(page).getByRole('link', { name: 'Download pipeline report schema' }).click()
  const file = await (await started).path()
  const schema = JSON.parse(await readFile(file!, 'utf8'))
  expect(schema.required).toContain('artifacts')
  expect(schema.required).not.toContain('trials')
  await dialog(page)
    .getByLabel('Challenger report (JSON)', { exact: true })
    .fill(JSON.stringify({ ...report, champion_id: 'override' }))
  await dialog(page).getByRole('button', { name: 'Submit for evaluation' }).click()
  await expect(dialog(page).getByRole('alert')).toContainText('champion_id')
  await dialog(page)
    .getByLabel('Open a report file')
    .setInputFiles({
      name: 'challenger.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(report)),
    })
  await dialog(page).getByRole('button', { name: 'Submit for evaluation' }).click()
  await expect(dialog(page)).toContainText('Candidate review')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  await page.clock.runFor(6000)
  await dialog(page).getByRole('button', { name: 'Model details' }).click()
  await expect(dialog(page)).toContainText(report.pipeline_run_ref)
  await expect(dialog(page).getByRole('button', { name: /^Trial / })).toHaveCount(0)
  await dialog(page).getByRole('button', { name: 'Training lineage', exact: true }).click()
  await expect(dialog(page)).toContainText(report.notebook_uri)
  await expect(dialog(page)).not.toContainText('Search-space snapshot')
})
test('published GCS receipt registers real daily objects and auditable combined membership', async ({
  page,
}) => {
  await nav(page, 'Data')
  await page.getByRole('button', { name: 'Open six-month GCS dataset' }).click()
  await expect(dialog(page)).toContainText('50,112 / 576')
  await expect(dialog(page).getByRole('link', { name: 'Open in Cloud Storage' })).toHaveAttribute(
    'href',
    'https://console.cloud.google.com/storage/browser/ml-lifecycle-dev-data/hospitalization-30d/model_data/',
  )
  await close(page)
  await page.getByRole('button', { name: 'Register Dataset', exact: true }).click()
  await dialog(page).getByRole('button', { name: 'Published GCS manifest', exact: true }).click()
  await dialog(page).getByRole('button', { name: 'Load six-month GCS dataset' }).click()
  await expect(dialog(page)).toContainText('50,112 / 576')
  await dialog(page).getByRole('button', { name: 'Register GCS Snapshot' }).click()
  await dialog(page).getByRole('button', { name: 'Patient ID + time holdout', exact: true }).click()
  await expect(dialog(page)).toContainText('Published partition audit')
  await expect(dialog(page)).toContainText('11,428')
  await expect(dialog(page)).toContainText('1,340')
  await expect(dialog(page)).toContainText('share 0 patients')
  await close(page)
  await page.reload()
  await page.getByRole('button', { name: 'Saved splits', exact: true }).click()
  await expect(
    page.locator('.table-title').filter({ hasText: 'Patient ID + time holdout' }),
  ).toHaveCount(1)
})

test('resource mappings and QA and Prod runs follow a pinned revision into a Prod handoff', async ({ page }) => {
  await nav(page, 'Project Settings')
  const resources = page.getByRole('region', { name: 'Google Cloud projects' })
  await resources.getByText('Cloud links and resource IDs').click()
  await resources.getByLabel('Configure environment').selectOption('qa')
  await expect(resources.getByRole('link', { name: /Open data bucket/ })).toHaveAttribute(
    'href', 'https://console.cloud.google.com/storage/browser/ml-lifecycle-qa-data?project=ml-lifecycle-qa',
  )
  await expect(resources.getByRole('link', { name: /Open artifact bucket/ })).toHaveAttribute('title', 'gs://ml-lifecycle-qa-artifacts')
  await expect(resources.getByRole('link', { name: 'Open BigQuery dataset', exact: false }))
    .toHaveAttribute('title', 'ml-lifecycle-qa.model_lifecycle')
  await nav(page, 'Promotion')
  const qa = page.getByRole('region', { name: 'QA stage' })
  const prod = page.getByRole('region', { name: 'Prod stage' })
  await expect(prod.getByRole('button', { name: /Prepare Prod handoff/ })).toHaveCount(0)
  await qa.getByRole('button', { name: /Prepare QA handoff/ }).click()
  await dialog(page).getByLabel('QA outcome').selectOption('failed')
  await dialog(page).getByRole('button', { name: 'Simulate QA run' }).click()
  await expect(dialog(page)).toContainText('QA failed')
  await close(page)
  await expect(prod.getByRole('button', { name: /Prepare Prod handoff/ })).toHaveCount(0)
  await qa.getByRole('button', { name: /Prepare QA handoff/ }).click()
  await dialog(page).getByRole('button', { name: 'Simulate QA run' }).click()
  await expect(dialog(page)).toContainText('QA passed')
  await expect(dialog(page).getByRole('region', { name: 'QA evaluation' })).toContainText('Dev champion (reference)')
  const qaUrl = page.url()
  await dialog(page).getByRole('button', { name: /Prepare Prod handoff/ }).click()
  await expect(dialog(page)).toContainText('Awaiting Prod run')
  await dialog(page).getByRole('button', { name: 'Simulate Prod run' }).click()
  await expect(dialog(page)).toContainText('Prod passed')
  await expect(page).not.toHaveURL(qaUrl)
  const shared = await page.context().newPage()
  await shared.goto(page.url())
  await expect(dialog(shared)).toContainText('Prod passed')
  await dialog(shared).getByRole('link', { name: 'View QA handoff' }).click()
  await expect(shared).toHaveURL(qaUrl)
  await expect(dialog(shared)).toContainText('QA passed')
  await shared.close()
  await dialog(page).getByRole('button', { name: 'Copy handoff JSON' }).click()
  const exported = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))
  expect(exported.destination.vertex.project_id).toBe('demo-prod')
  expect(exported.destination.input_data.bucket_uri).toBe('demo://prod/data')
  expect(exported.destination.artifact_store.planned_prefix).toContain('demo://prod/releases/')
  expect(exported.qa.destination.input_data.bucket_uri).toBe('demo://qa/data')
  expect(exported.destination.bigquery).toEqual({
    dataset_project_id: 'demo-prod', dataset_id: 'model_lifecycle', job_project_id: 'demo-prod',
  })
  expect(exported.qa.destination.bigquery.dataset_project_id).toBe('demo-qa')
  expect(exported.qa.evaluation.outcome).toBe('passed')
  expect(exported.evaluation.outcome).toBe('passed')
  expect(exported.training_run.recipe.name).toBeTruthy()
  expect(exported.champion.artifacts.manifest_generation).toBeTruthy()
  const download = page.waitForEvent('download')
  await dialog(page).getByRole('button', { name: 'Download handoff' }).click()
  const file = await (await download).path()
  expect(JSON.parse(await readFile(file!, 'utf8'))).toEqual(exported)
  await dialog(page).getByRole('button', { name: 'Simulate release' }).click()
  const release = dialog(page).getByRole('region', { name: 'Release' })
  await expect(release).toContainText('Serving in Prod')
  await expect(release).toContainText('demo-prod/')
  await close(page)
  await page.reload()
  await expect(prod).toContainText('Serving since')
  await nav(page, 'Project Settings')
  await expect(resources.getByLabel('Configure environment')).toHaveValue('qa')
  await nav(page, 'Promotion')
  await prod.getByRole('button', { name: 'Configure Prod' }).click()
  await expect(page.getByLabel('Configure environment')).toHaveValue('prod')
  await page.getByRole('textbox', { name: 'BigQuery job project ID', exact: true }).fill('prod-compute-new')
  await page.getByRole('button', { name: 'Save Cloud Projects' }).click()
  await nav(page, 'Promotion')
  await prod.getByRole('button', { name: 'View Prod handoff' }).click()
  await dialog(page).getByRole('button', { name: 'Copy handoff JSON' }).click()
  expect(JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))).toEqual(exported)
})

test('demo rehearsals make zero Vertex or delivery requests across refresh', async ({page})=>{
  const requests:string[]=[]
  page.on('request',r=>{if(/\/api\/(vertex|dataset-snapshots)/.test(r.url()))requests.push(r.url())})
  await nav(page,'Models')
  await page.reload()
  await page.clock.runFor(31000)
  await expect(page.getByRole('heading',{name:'Models',exact:true})).toBeVisible()
  expect(requests).toEqual([])
})

test('the sidebar stays on the selected model through Family overview and Source Data', async ({ page }) => {
  const projectNav = page.getByRole('navigation', { name: 'Main navigation' })
  const items = [
    'Overview', 'Models', 'Promotion', 'Data', 'Family overview', 'Pipelines', 'Source Data', 'Project settings',
  ]
  await page.goto('/?workspace=demo#/hospitalization-60d/overview')
  const selector = page.getByRole('button', { name: 'Select model project · Hospitalization Risk · 60 days' })
  await expect(projectNav.locator('button, a')).toHaveText(items)
  await projectNav.getByRole('button', { name: 'Family overview' }).click()
  await expect(page).toHaveURL(/#\/families\/Hospitalization%20Risk$/)
  await expect(selector).toBeVisible()
  await expect(projectNav.locator('button, a')).toHaveText(items)
  await expect(projectNav.getByRole('button', { name: 'Family overview' })).toHaveAttribute('aria-current', 'page')
  // Reloading the family page keeps the same model rather than the family's first one.
  await page.reload()
  await expect(selector).toBeVisible()
  await projectNav.getByRole('button', { name: 'Source Data' }).click()
  await expect(page).toHaveURL(/#\/hospitalization-60d\/source-data$/)
  await expect(page.getByRole('heading', { name: 'Source data catalog' })).toBeVisible()
  await expect(selector).toBeVisible()
  await expect(projectNav.locator('button, a')).toHaveText(items)
  await page.getByLabel('Environment', { exact: true }).selectOption('qa')
  await expect(page).toHaveURL(/#\/hospitalization-60d\/source-data\?environment=qa$/)
  await page.reload()
  await expect(page.getByLabel('Environment', { exact: true })).toHaveValue('qa')
  await nav(page, 'Data')
  await page.getByRole('link', { name: 'Browse source data' }).click()
  await expect(page.getByRole('heading', { name: 'Source data catalog' })).toBeVisible()
  await page.getByRole('link', { name: 'Continue to datasets' }).click()
  await expect(page.getByRole('heading', { name: 'Data', exact: true })).toBeVisible()

  // All Projects is not a model page, so it keeps the shared standalone catalog link.
  await page.getByRole('banner').getByRole('button', { name: 'Workspace', exact: true }).click()
  const sharedCatalog = projectNav.getByRole('link', { name: 'Source Data' })
  await expect(sharedCatalog).toHaveAttribute('href', '/source-data/?from=' + encodeURIComponent('/?workspace=demo#/projects'))
  await sharedCatalog.click()
  await page.getByRole('link', { name: 'Model Lifecycle' }).click()
  await expect(page).toHaveURL(/workspace=demo#\/projects$/)
})

test('a model and its open details link directly to the owning family on desktop and mobile', async ({ page }) => {
  const overview = page.url()
  const name = 'Back to Hospitalization Risk family'
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 860 })
    await page.goto(overview)
    await page.getByRole('main').getByRole('link', { name, exact: true }).click()
    await expect(page).toHaveURL(/#\/families\/Hospitalization%20Risk$/)
    await page.goBack()
    await page.locator('.hero-identity button').click()
    await dialog(page).getByRole('link', { name, exact: true }).click()
    await expect(page).toHaveURL(/#\/families\/Hospitalization%20Risk$/)
    await expect(dialog(page)).toHaveCount(0)
    await page.goBack()
    await expect(dialog(page).getByRole('link', { name, exact: true })).toBeVisible()
  }
})

test('add a hospitalization outcome and switch back to the independent all-cause champion', async ({ page }) => {
  await page.getByRole('button', { name: 'Add outcome or horizon' }).click()
  const form = dialog(page)
  await expect(form.getByLabel('Model family (optional)')).toHaveValue('Hospitalization Risk')
  await form.getByLabel('Project name').fill('Unplanned admission risk')
  await form.getByLabel('Outcome', { exact: true }).fill('Unplanned admission')
  await form.getByLabel('Prediction target').fill('unplanned_admission_60d')
  await form.getByLabel('Prediction horizon (days)').fill('60')
  await form.getByRole('button', { name: 'Create Project' }).click()
  const family = page.getByRole('region', { name: 'Prediction question' })
  await expect(family.getByLabel('Outcome')).toHaveValue('Unplanned admission')
  await expect(family.getByRole('button', { name: '60 days' })).toHaveAttribute('aria-pressed', 'true')
  await expect(family.getByRole('button', { name: '30 days' })).toHaveCount(0)
  await family.getByLabel('Outcome').selectOption('All-cause admission')
  await expect(page).toHaveURL(/hospitalization-60d\/overview$/)
  await family.getByRole('button', { name: '30 days' }).click()
  await expect(page.locator('.hero-score')).toContainText('0.800')
})
