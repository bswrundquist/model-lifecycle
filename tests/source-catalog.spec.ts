import { test, expect } from '@playwright/test'
import { readFile, readdir } from 'node:fs/promises'
import { activeBinding } from '../src/domain/bindings'

test('catalog opens directly and serves the original monthly files without a model workspace', async ({ page }) => {
  const projectRequests: string[] = []
  page.on('request', request => {
    if (/\/api\/(vertex|dataset-snapshots)/.test(request.url())) projectRequests.push(request.url())
  })
  await page.goto('/source-data/')
  const monthly = page.getByRole('region', { name: 'Monthly Parquet files' })
  for (const feed of ['Patients', 'Encounters', 'Diagnoses', 'Labs', 'Medication orders'])
    await expect(monthly.getByText(feed, { exact: true }).first()).toBeVisible()
  const patientFeed = monthly.getByRole('row').filter({ has: page.getByRole('link', { name: 'Download Patients Parquet' }) })
  await patientFeed.getByRole('button', { name: 'Show 4 columns in Patients' }).click()
  const columns = monthly.getByRole('table', { name: 'Columns in Patients' })
  await expect(columns.getByRole('rowheader', { name: /patient_id/ })).toContainText('Key')
  await expect(columns.getByRole('row', { name: /preferred_language/ })).toContainText('Language code')
  await expect(page.getByRole('region', { name: 'Use these files' }).getByLabel('Python · Polars · join labs to their visits', { exact: true }))
    .toContainText('validate="m:1"')
  const snapshots = page.getByRole('region', { name: 'Published snapshots' })
  const marked = snapshots.getByText('Active Dev training input', { exact: true })
  const inputs = Object.values(activeBinding('dev').horizons)
  await expect(marked).toHaveCount(inputs.length)
  for (const input of inputs) {
    const article = snapshots.getByRole('article').filter({ has: page.locator(`a[href="${input.url}"]`) })
    await expect(article).toContainText('Active Dev training input')
  }
  await expect(snapshots.getByRole('heading', { name: /ml-lifecycle-prod/ })).toHaveCount(0)
  await snapshots.getByText(/Earlier copies in the shared project/).click()
  for (const suffix of ['', '-60d', '-90d']) {
    const link = snapshots.locator(`a[href="/datasets/patient-observations${suffix}.json"]`)
    await expect(link).toHaveText('View snapshot receipt')
    await expect(link.locator('..').getByRole('link', { name: 'Open in Cloud Storage' }))
      .toHaveAttribute('href', /^https:\/\/console.cloud.google.com\/storage\/browser\//)
  }
  await page.getByLabel('Environment', { exact: true }).selectOption('qa')
  await expect(snapshots.getByRole('heading', { name: /ml-lifecycle-qa/ })).toHaveCount(3)
  await expect(marked).toHaveCount(0)
  await expect(snapshots.getByRole('article')).toHaveCount(3)
  await page.getByLabel('Month', { exact: true }).selectOption('2026-03')
  const link = monthly.getByRole('link', { name: 'Download Encounters Parquet' })
  await expect(link).toHaveAttribute('href', /environment=qa&month=2026-03/)
  await expect(monthly).toContainText('Inpatient')
  await expect(monthly).toContainText('Emergency')
  await expect(monthly).toContainText('Outpatient')
  const file = page.waitForEvent('download')
  await link.click()
  const download = await file
  expect(download.suggestedFilename()).toBe('qa-2026-03-encounters.parquet')
  expect(await readFile((await download.path())!)).toEqual(
    await readFile('data/monthly_encounters/month=2026-03/qa/encounters.parquet'),
  )
  await page.getByLabel('Environment', { exact: true }).selectOption('prod')
  await expect(snapshots.getByRole('heading', { name: /ml-lifecycle-prod/ })).toHaveCount(3)
  await expect(marked).toHaveCount(0)
  await expect(snapshots.getByRole('article')).toHaveCount(3)
  expect(await page.evaluate(() => localStorage.getItem('model-lifecycle.workspace.v2'))).toBeNull()
  expect(projectRequests).toEqual([])
})

test('the project lifecycle opens Prod feed monitoring with drift, volume and quality by month', async ({ page }) => {
  await page.goto('/?workspace=demo#/hospitalization-30d/overview')
  const lifecycle = page.getByRole('navigation', { name: 'Project workflow' })
  await expect(lifecycle.getByRole('link')).toHaveCount(5)
  await lifecycle.getByRole('link', { name: /Monitor/ }).click()
  await expect(page).toHaveURL(/#\/hospitalization-30d\/source-data\?environment=prod&focus=monitoring$/)
  await expect(page.getByLabel('Environment', { exact: true })).toHaveValue('prod')

  // Appending a month must not break this check, so read the series from disk.
  const months = (await readdir('data/monthly_encounters')).filter(name => /^month=\d{4}-\d{2}$/.test(name)).sort()
  const label = (folder: string) => new Date(folder.slice(6) + '-01T00:00:00Z')
    .toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })
  const panel = page.getByRole('region', { name: 'Feed monitoring' })
  await expect(panel.getByRole('status')).toContainText(`${label(months.at(-1)!)} compared with ${label(months[0])}`)
    const grid = panel.getByRole('table')
  await expect(grid.getByRole('columnheader')).toHaveCount(months.length + 1)
  for (const signal of ['Patient age', 'Encounter type mix', 'Hemoglobin result (g/dL)', 'Medication mix'])
    await expect(grid.getByRole('rowheader', { name: new RegExp(signal.replace(/[()]/g, '\\$&')) })).toBeVisible()
  // The October roster expansion is a volume shift; the seeded defects stay inside tolerance.
  const diagnoses = grid.getByRole('row', { name: /Diagnoses rows/ })
  await expect(diagnoses.locator('td.flagged')).toHaveCount(1)
  await expect(diagnoses.locator('td.flagged')).toContainText('+26%')
  await expect(grid.getByRole('row', { name: /Duplicate lab rows/ }).locator('td.flagged')).toHaveCount(0)

  await panel.getByLabel('Reference month').selectOption('2026-06')
  await expect(panel.getByRole('status')).toContainText('compared with Jun 2026')
  await expect(grid.getByRole('columnheader', { name: /Jun 2026\s*Reference/ })).toBeVisible()

  // The catalog opens inside the model project, so its sidebar stays put.
  const sidebar = page.getByRole('navigation', { name: 'Main navigation' })
  await expect(sidebar.getByRole('button', { name: 'Source Data' })).toHaveAttribute('aria-current', 'page')
  await sidebar.getByRole('button', { name: 'Overview', exact: true }).click()
  await expect(page).toHaveURL(/workspace=demo#\/hospitalization-30d\/overview$/)
})

test('the Monitor step reports the latest Prod verdict and stays usable when monitoring is unavailable', async ({ page }) => {
  const lifecycle = page.getByRole('navigation', { name: 'Project workflow' })
  const monitor = lifecycle.getByRole('link', { name: /Monitor/ })
  await page.route('**/api/source-data/monitoring*', route => route.fulfill({ json: { summary: {
    month: '2026-11', status: 'drift', drifted: ['Patient age'], watch: [], quality: [], volume: 'ok',
  } } }))
  await page.goto('/?workspace=demo#/hospitalization-30d/overview')
  await expect(monitor).toContainText('Drift in Patient age · Nov 2026')
  await expect(monitor.locator('small')).toHaveClass(/monitor-alert drift/)
  // No champion input section yet (under 90 days of history): the card stays hidden.
  await expect(page.getByRole('region', { name: 'Champion inputs in Prod' })).toHaveCount(0)

  await page.unroute('**/api/source-data/monitoring*')
  const feature = (key: string, label: string, psi: number, status: string) => ({
    key, label, values: [
      { month: '2026-02', psi: 0, status: 'stable', mean: 1 },
      { month: '2026-11', psi, status, mean: 1.4 },
    ],
  })
  await page.route('**/api/source-data/monitoring*', route => route.fulfill({ json: {
    summary: { month: '2026-11', status: 'stable', drifted: [], watch: [], quality: [], volume: 'ok' },
    modelInputs: {
      reference: '2026-02', months: ['2026-02', '2026-11'],
      features: [
        feature('age_years', 'Age', 0.01, 'stable'),
        feature('ed_visits_30d', 'ED visits, 30 days', 0.31, 'drift'),
      ],
      summary: { month: '2026-11', status: 'drift', drifted: ['ED visits, 30 days'], watch: [] },
    },
  } }))
  await page.reload()
  await expect(monitor).toContainText('Champion input drift: ED visits, 30 days · Nov 2026')
  await expect(monitor.locator('small')).toHaveClass(/monitor-alert drift/)
  const inputs = page.getByRole('region', { name: 'Champion inputs in Prod' })
  await expect(inputs).toContainText('compared with Feb 2026')
  await expect(inputs.getByRole('status')).toContainText('ED visits, 30 days drift')
  // Header plus one row per monitored input; demo datasets carry no feature list to narrow it.
  await expect(inputs.getByRole('row')).toHaveCount(3)

  // December's 90-day history has a missing month, so November's input drift is not shown as December's.
  await page.unroute('**/api/source-data/monitoring*')
  await page.route('**/api/source-data/monitoring*', route => route.fulfill({ json: {
    summary: { month: '2026-12', status: 'stable', drifted: [], watch: [], quality: [], volume: 'ok', modelInputs: 'gap' },
    historyDays: 120,
    modelInputs: {
      reference: '2026-02', months: ['2026-02', '2026-11'],
      features: [feature('ed_visits_30d', 'ED visits, 30 days', 0.31, 'drift')],
      summary: { month: '2026-11', status: 'drift', drifted: ['ED visits, 30 days'], watch: [] },
    },
  } }))
  await page.reload()
  await expect(monitor).toContainText('Champion inputs not checked · Dec 2026 history incomplete')
  await expect(monitor.locator('small')).toHaveClass(/monitor-alert investigate/)
  await expect(inputs.getByRole('note')).toContainText('Not checked for Dec 2026: its 120-day history')
  await expect(inputs.getByRole('note')).toContainText('from Nov 2026')

  // A missing month can hold back every month after the reference. Nothing is rebuilt, and it still alerts.
  await page.unroute('**/api/source-data/monitoring*')
  await page.route('**/api/source-data/monitoring*', route => route.fulfill({ json: {
    summary: { month: '2026-12', status: 'stable', drifted: [], watch: [], quality: [], volume: 'ok', modelInputs: 'gap' },
    modelInputs: null,
  } }))
  await page.reload()
  await expect(monitor).toContainText('Champion inputs not checked · Dec 2026 history incomplete')
  await expect(monitor.locator('small')).toHaveClass(/monitor-alert investigate/)

  await page.unroute('**/api/source-data/monitoring*')
  await page.route('**/api/source-data/monitoring*', route => route.fulfill({ status: 503, json: { error: 'unavailable' } }))
  await page.reload()
  await expect(monitor).toContainText('Prod source feed drift and quality')
  await expect(monitor).toHaveAttribute('href', '#/hospitalization-30d/source-data?environment=prod&focus=monitoring')
})
