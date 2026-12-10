import { test, expect } from '@playwright/test'
import { makeFreshWorkspace } from '../src/domain/seed'
import { challengerExample, submitChallenger } from '../src/domain/releases'
import { registerTrainingFixture } from './training-fixture'
import receipt from '../public/datasets/dev/patient-observations-60d.json' with { type: 'json' }

test('monthly candidates open verification for that exact model inside its review', async ({ page }) => {
  const db = makeFreshWorkspace()
  const p = db.projects.find((project) => project.horizon === 60)!
  registerTrainingFixture(db, p, receipt)
  const report = challengerExample(db, p)
  const trainingMonth = Date.UTC(2026, 10, 30)
  const registered = Date.UTC(2026, 11, 1)
  const candidate = submitChallenger(db, p.id, report, registered, {
    completedAt: new Date(trainingMonth).toISOString(), run: report.pipeline_run_ref,
    uri: 'gs://example/report', generation: '1', sha256: 'a'.repeat(64),
  })
  const december = submitChallenger(db, p.id, { ...report, name: 'December candidate', model_version_id: 'second-version', pipeline_run_ref: 'second-run' }, registered)
  december.training = { datasetId: 'external-snapshot', assignmentId: 'external-split' }
  await page.route('**/api/workspace', (r) => r.fulfill({ json: { db, version: 1 } }))
  await page.route('**/api/vertex/challengers*', (r) => r.fulfill({ json: { connection: {}, runs: [] } }))
  const checks: string[] = []
  await page.route('**/api/model-verification?**', (route) => {
    const params = new URL(route.request().url()).searchParams
    checks.push([route.request().method(), params.get('project'), params.get('model')].join('/'))
    return route.fulfill({ json: { reason: 'Awaiting a recorded measurement.' } })
  })
  await page.goto('/#/' + p.id + '/models')
  await expect(page.getByLabel('Run month').locator('option')).toHaveText(['All months', 'December 2026', 'November 2026'])
  await expect(page.getByRole('region', { name: 'December 2026' })).toContainText('Registered')
  await expect(page.getByRole('region', { name: 'December 2026' })).toContainText('Awaiting snapshot registration')
  await page.getByLabel('Run month').selectOption('2026-11')
  const month = page.getByRole('region', { name: 'November 2026' })
  await expect(month).toContainText('Trained')
  await expect(page.getByRole('link', { name: 'December candidate' })).toHaveCount(0)
  const snapshot = db.datasets.find((dataset) => dataset.id === candidate.training?.datasetId)!
  await month.getByRole('button', { name: snapshot.name, exact: true }).click()
  await expect(page.getByRole('dialog')).toContainText(snapshot.name)
  await page.getByRole('button', { name: 'Close dialog' }).click()
  await month.getByRole('link', { name: candidate.name, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('An evaluation scores predictions on data set aside before training.')
  expect(checks).toEqual([])
  await dialog.getByText('Verify this model', { exact: true }).click()
  await expect(dialog).toContainText('Awaiting a recorded measurement.')
  expect(checks).toEqual(['GET/' + p.id + '/' + candidate.id])
  await dialog.getByRole('button', { name: 'Close dialog' }).click()
  await expect(page.getByLabel('Run month')).toHaveValue('2026-11')
})

test('a failed reference replay stays distinct from workspace models and other horizons', async ({
  page,
}) => {
  await page.route('**/api/dev-inference/60d*', (route) =>
    route.fulfill({ status: 503, json: { error: 'No test deployment selected.' } }),
  )
  let failed = false
  const checks: string[] = []
  await page.route('**/api/model-verification?**', (route) => {
    const request = route.request()
    checks.push(request.method())
    if (request.method() === 'POST') failed = true
    return route.fulfill({
      json: {
        record: {},
        ...(failed && {
          checkedAt: Date.UTC(2026, 11, 7),
          error: 'Local fit did not reproduce saved model bytes',
        }),
      },
    })
  })
  await page.goto('/#/hospitalization-60d/verification/reference')
  await expect(page.getByLabel('Run to verify')).toHaveValue('reference')
  await expect(page.getByText('Showing an earlier Dev run', { exact: false })).toBeVisible()
  await page.getByRole('button', { name: 'Run check' }).click()
  await expect(page.getByText('Last check failed', { exact: false })).toBeVisible()
  await expect(page.getByText('Local fit did not reproduce saved model bytes')).toBeVisible()
  await expect(page.getByText('Sample prediction', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '30 days', exact: true }).click()
  await expect(page).toHaveURL(/hospitalization-30d\/verification$/)
  await expect(page.getByText('Local fit did not reproduce saved model bytes')).toHaveCount(0)
  await page.goBack()
  await expect(page.getByLabel('Run to verify')).toHaveValue('reference')
  await expect(page.getByText('Last check failed', { exact: false })).toBeVisible()
  expect(checks.filter((method) => method === 'POST')).toHaveLength(1)
})

test('Dev inference verifies the cloud execution and output independently of model replay', async ({
  page,
}) => {
  let status = 'reference'
  let earlierBinding = true
  let launches = 0
  let reads = 0
  await page.route('**/api/model-verification?**', (route) =>
    route.fulfill({ json: { reason: 'Run not selected' } }),
  )
  await page.route('**/api/dev-inference/60d*', (route) => {
    if (route.request().method() === 'POST') {
      launches++
      status = 'running'
    } else reads++
    return route.fulfill({
      json: {
        status,
        project: earlierBinding ? 'previous-dev' : 'active-dev',
        ...(earlierBinding && { replayBlocked: 'The recorded release belongs to previous-dev.' }),
        version: 'centroid-reference',
        image: 'image@sha256:abc',
        day: '2026-10-29',
        expected: 299,
        tableUrl: 'https://console.cloud.google.com/bigquery',
        ...(status === 'verified' && {
          receipt: {
            persisted: 299,
            inserted: 0,
            duplicates: 0,
            sha256: 'abc',
            writer: 'first-run',
            knownScore: -25,
          },
        }),
        ...(status === 'failed' && {
          detail: 'Cloud execution receipt differs from the pinned deployment.',
        }),
      },
    })
  })
  await page.goto('/#/hospitalization-60d/verification/reference')
  const card = page.getByRole('region', { name: 'Dev batch inference' })
  await expect(card.getByText('Recorded reference deployment')).toBeVisible()
  await expect(card.getByRole('button', { name: 'Replay this snapshot' })).toBeDisabled()
  expect(launches).toBe(0)
  earlierBinding = false
  status = 'ready'
  await card.getByRole('button', { name: 'Check previous execution' }).click()
  await expect(card.getByText('Awaiting first run')).toBeVisible()
  await card.getByRole('button', { name: 'Replay this snapshot' }).click()
  await expect(card.getByRole('button', { name: 'Scoring…' })).toBeDisabled()
  status = 'verified'
  await expect(card.getByText('Output verified in BigQuery')).toBeVisible()
  await expect(card.getByText('299 / 299')).toBeVisible()
  expect(launches).toBe(1)
  const finishedReads = reads
  await page.clock.install()
  await page.clock.runFor(31000)
  expect(reads).toBe(finishedReads)
  status = 'failed'
  await card.getByRole('button', { name: 'Refresh status' }).click()
  await expect(card.getByText('Execution failed verification')).toBeVisible()
  await expect(card.getByText('299 / 299')).toHaveCount(0)
})
