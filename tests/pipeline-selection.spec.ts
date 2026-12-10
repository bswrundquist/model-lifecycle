import { test, expect, type Page } from '@playwright/test'
import { activeBinding } from '../src/domain/bindings'
import { makeFreshWorkspace } from '../src/domain/seed'
import { registerTrainingFixture } from './training-fixture'
import { trainingCapability } from '../src/domain/preflight'
import type { CatalogEntry, PipelineCapability } from '../src/domain/pipelines'
import { explorationSchema, type ExplorationRequest } from '../src/domain/explorations'
import receipt from '../public/datasets/dev/patient-observations-60d.json' with { type: 'json' }

async function reviewFixture(page: Page) {
  const db = makeFreshWorkspace(),
    p = db.projects.find((p) => p.horizon === 60)!,
    b = activeBinding('dev')
  registerTrainingFixture(db, p, receipt)
  const v: CatalogEntry = {
    id: 'baseline',
    source: 'Built-in',
    name: 'Hospitalization baseline',
    owner: 'Model Lifecycle',
    family: 'nearest-centroid',
    template: b.template,
    digest: b.template.split(':').at(-1)!,
    version: 'v1',
    projects: [p.id],
    targets: [p.target],
    horizons: [60],
    binding: b.revision,
    inputContract: 'model-lifecycle-model-inputs/v1',
    scorer: 'scoring-v1',
    status: 'enabled',
    reason: '',
  }
  const other: CatalogEntry = {
    ...v,
    id: 'team',
    family: 'random-forest',
    name: 'Care analytics forest',
    source: 'Artifact Registry',
    version: 'v2',
    qualification: { run: 'qualified', parameters: { seed: 42, trees: 64, depth: 4 } },
  }
  const cap: PipelineCapability = {
    ...trainingCapability(db, p),
    entries: [v, other],
    defaultId: v.id,
    assignmentRevision: 1,
  }
  await page.route('**/api/workspace', (r) => r.fulfill({ json: { db, version: 1 } }))
  await page.route('**/api/dataset-snapshots*', (r) =>
    r.fulfill({ json: { receipts: [], next: 0, more: false } }),
  )
  await page.route('**/api/vertex/challengers*', (r) =>
    r.fulfill({
      json: {
        connection: {
          project: b.project,
          region: b.region,
          modelProject: p.id,
          runner: b.runner,
          root: b.root,
          binding: b.revision,
        },
        runs: [],
      },
    }),
  )
  await page.route('**/api/vertex/capability?*', (r) => r.fulfill({ json: cap }))
  return { p, v, other, cap, b }
}

test('the catalog lists enabled recipes and opens the chosen version without starting training', async ({ page }) => {
  const { p, cap, other } = await reviewFixture(page)
  const submitted: string[] = []
  page.on('request', (req) => {
    if (req.url().includes('/api/vertex/train?')) submitted.push(req.url())
  })
  const url = 'https://github.com/bswrundquist/vertex-ai-pipelines/tree/test/pipelines/simple_regression'
  await page.route('**/api/pipeline-repository', r => r.fulfill({ json: { revision: 'test', entries: [{ id: 'simple_regression', url }] } }))
  await page.goto('/#/' + p.id + '/pipelines')
  const catalog = page.getByRole('region', { name: 'Repository definitions' })
  await expect(catalog.getByRole('link', { name: 'simple regression' })).toHaveAttribute('href', url)
  await expect(page.getByRole('checkbox')).toHaveCount(0)
  await page.getByRole('link', { name: 'Review Care analytics forest v2' }).click()
  const chooser = page.getByLabel('Training pipeline', { exact: true })
  await expect(chooser).toHaveValue(other.id)
  await page.reload()
  await expect(chooser).toHaveValue(other.id)
  await expect(page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Pipelines' })).toHaveAttribute('aria-current', 'page')
  cap.entries = cap.entries.filter((entry) => entry.id !== other.id)
  await page.reload()
  await expect(page.getByText('This pipeline version is unavailable.', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: /Train 60-day/ })).toBeDisabled()
  expect(submitted).toEqual([])
  await page.goto('/#/' + p.id + '/pipelines')
  await expect(catalog.getByRole('listitem')).toHaveCount(1)
})

test('one-run override preserves the saved default and unavailable defaults need a new selection', async ({
  page,
}) => {
  const { p, v, other, cap, b } = await reviewFixture(page)
  const requests: string[] = []
  await page.route('**/api/vertex/train?*', (r) => {
    const query = new URL(r.request().url()).searchParams
    requests.push(query.get('version')!)
    return r.fulfill({ json: { id: query.get('id'), binding: b.revision } })
  })
  await page.goto('/#/' + p.id + '/pipelines/train')
  const chooser = page.getByLabel('Training pipeline', { exact: true }),
    train = page.getByRole('button', { name: /Train 60-day/ })
  await expect(chooser).toHaveValue(v.id)
  await chooser.selectOption(other.id)
  await train.click()
  await expect(chooser).toHaveValue(v.id)
  expect(requests).toEqual([other.id])
  cap.entries = [v, { ...other, status: 'retired', reason: 'This version was retired.' }]
  cap.defaultId = other.id
  await page.reload()
  await expect(page.getByRole('status').filter({ hasText: 'saved default' })).toContainText(
    'retired',
  )
  await expect(train).toBeDisabled()
  await chooser.selectOption(v.id)
  await expect(train).toBeEnabled()
  cap.entries = [v, other]
  cap.defaultId = null
  await page.reload()
  await expect(chooser).toHaveValue('')
  await expect(train).toBeDisabled()
})

test('choosing a pipeline before registering data returns to the same fit review', async ({ page }) => {
  const { p, other, cap } = await reviewFixture(page)
  let db = makeFreshWorkspace()
  await page.route('**/api/workspace', async route => {
    if (route.request().method() === 'PUT') db = route.request().postDataJSON()
    await route.fulfill({ json: { db, version: 1 } })
  })
  await page.route('**/api/vertex/capability?*', route => {
    const current = db.projects.find(project => project.id === p.id)!
    return route.fulfill({ json: { ...cap, ...trainingCapability(db, current) } })
  })
  const launches: string[] = []
  page.on('request', request => {
    if (request.url().includes('/api/vertex/train?')) launches.push(request.url())
  })
  const path = '/#/' + p.id + '/pipelines/train/' + encodeURIComponent(other.id)
  await page.goto(path)
  await page.getByRole('button', { name: 'Register published Dev input' }).click()
  const form = page.getByRole('dialog')
  await form.getByRole('button', { name: 'Use dataset and review holdout' }).click()
  await form.getByText('Define different patient percentages').click()
  await form.getByLabel('Validation patients (%)').fill('20')
  const pending = 'More labeled observations are needed across the requested windows.'
  await page.route('**/api/patient-holdout?*', route => route.fulfill({ json: {
    ...receipt, assignments: [], assignment_pending: pending,
    policy: { ...receipt.policy, training_basis_points: 6500, validation_basis_points: 2000 },
  } }))
  await form.getByRole('button', { name: 'Publish split in Dev' }).click()
  await expect(form.getByRole('alert')).toHaveText(pending)
  await form.getByRole('button', { name: 'Use this holdout' }).click()
  await expect(form).toHaveCount(0)
  await expect(page).toHaveURL(url => url.hash === path.slice(1))
  await expect(page.getByLabel('Training pipeline', { exact: true })).toHaveValue(other.id)
  expect(launches).toEqual([])
})

test('split review previews the exact family budget before submitting one exploration', async ({
  page,
}) => {
  const { p, v, other, cap } = await reviewFixture(page)
  const requests: ExplorationRequest[] = []
  await page.route('**/api/pipelines/experiments?*', (r) => r.fulfill({ json: [] }))
  await page.route('**/api/pipelines/explore', (r) => {
    requests.push(explorationSchema.parse(r.request().postDataJSON()))
    return r.fulfill({ json: {} })
  })
  await page.goto('/#/' + p.id + '/pipelines/train')
  await page.getByRole('button', { name: 'Explore models' }).click()
  await expect(page.getByText('1 billable fit ·', { exact: false })).toBeVisible()
  await page.getByRole('checkbox', { name: /Care analytics forest/ }).check()
  await expect(page.getByText('2 billable fits ·', { exact: false })).toBeVisible()
  await page.getByLabel('Trial limit per family').selectOption('3')
  await page.getByLabel('Maximum concurrent fits').fill('1')
  await page.getByLabel('Time budget (minutes)').fill('20')
  await expect(page.getByText('4 billable fits ·', { exact: false })).toBeVisible()
  expect(requests).toEqual([])
  await page.getByRole('button', { name: 'Start exploration in Dev' }).click()
  await expect(page).toHaveURL(/\/experiments$/)
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({
    versions: [v.id, other.id],
    perFamily: 3,
    concurrency: 1,
    minutes: 20,
    review: { project: p.id, split: cap.split, input: cap.input },
  })
})

test('Sampler previews and submits a bounded comparison of the three tree recipes', async ({
  page,
}) => {
  const { p, cap, other, v } = await reviewFixture(page)
  const forest = { ...other, name: 'Hospitalization Random Forest' }
  cap.entries = [
    v,
    forest,
    { ...other, id: 'xgb', family: 'xgboost', name: 'XGBoost' },
    { ...other, id: 'cat', family: 'catboost', name: 'CatBoost' },
  ]
  const requests: ExplorationRequest[] = []
  const fits: string[] = []
  await page.route('**/api/vertex/train?*', (route) => {
    fits.push(route.request().url())
    return route.fulfill({ status: 400, json: { error: 'Unexpected fit' } })
  })
  await page.route('**/api/pipelines/experiments?*', (route) => route.fulfill({ json: [] }))
  await page.route('**/api/pipelines/explore', (route) => {
    requests.push(explorationSchema.parse(route.request().postDataJSON()))
    return route.fulfill({ json: {} })
  })
  await page.goto('/#/' + p.id + '/pipelines/train')
  const chooser = page.getByLabel('Training pipeline', { exact: true })
  await chooser.selectOption({ label: 'Sampler' })
  await expect(
    chooser.locator('option:not([hidden])').filter({ hasNotText: 'Choose a version' }),
  ).toHaveText([/Random Forest/, /CatBoost/, /XGBoost/, 'Sampler'])
  await expect(page.getByText('6 billable fits ·', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: /Train 60-day/ })).toHaveCount(0)
  await chooser.selectOption(forest.id)
  await expect(page.getByRole('button', { name: 'Start Sampler in Dev' })).toHaveCount(0)
  await chooser.selectOption({ label: 'Sampler' })
  await page.getByText('Sampled configurations', { exact: true }).click()
  await expect(page.locator('details[open] li')).toHaveCount(6)
  expect(requests).toEqual([])
  await page.getByRole('button', { name: 'Start Sampler in Dev' }).click()
  await expect(page).toHaveURL(/\/experiments$/)
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({
    sampler: true,
    perFamily: 2,
    versions: [forest.id, 'xgb', 'cat'],
  })
  expect(fits).toEqual([])
})

test('a fresh tab can recover a reserved fit using its original request ID', async ({ page }) => {
  const { p, cap, b, v } = await reviewFixture(page)
  const reserved = {
    id: 'ml-ui-3f58cae1-7a96-419a-baa2-6abd454c07ad',
    project: p.id,
    binding: b.revision,
    input: cap.input!,
    version: v.id,
    dataset: cap.dataset!,
    split: cap.split!,
    policy: cap.policy,
    revision: cap.revision,
  }
  cap.reservations = [reserved]
  const launches: string[] = []
  await page.route('**/api/vertex/train?*', (route) => {
    const id = new URL(route.request().url()).searchParams.get('id')!
    launches.push(id)
    cap.reservations = []
    return route.fulfill({ json: { id, binding: b.revision } })
  })
  await page.goto('/#/' + p.id + '/pipelines/train')
  await page.getByRole('button', { name: 'Recover submission' }).click()
  await expect(
    page.getByRole('status').filter({ hasText: 'Submitted Dev training run' }),
  ).toContainText(reserved.id)
  await expect(page.getByRole('button', { name: 'Recover submission' })).toHaveCount(0)
  expect(launches).toEqual([reserved.id])
})

test('stopping an exploration shows cancellation until the remaining fit finishes', async ({
  page,
}) => {
  const { p, v, cap } = await reviewFixture(page)
  const id = '3f58cae1-7a96-419a-baa2-6abd454c07ad'
  const trialId = 'ml-trial-' + 'c'.repeat(40)
  const exploration = {
    request: {
      id,
      review: { project: p.id, dataset: cap.dataset, split: cap.split },
      minutes: 45,
      concurrency: 1,
      perFamily: 1,
    },
    created: Date.now(),
    horizon: 60,
    target: p.target,
    state: 'running',
    direction: 'maximize',
    counts: { patients: 56, positives: 14, rows: 75 },
    scorer: 'scoring-v1',
    seed: 42,
    trials: [
      {
        id: trialId,
        run: 'projects/example/locations/us-central1/pipelineJobs/' + trialId,
        recipe: v,
        parameters: {},
        state: 'running',
      },
    ],
    stopRequestedAt: undefined as number | undefined,
  }
  let stops = 0
  await page.route('**/api/pipelines/experiments?*', (r) => r.fulfill({ json: [exploration] }))
  await page.route('**/api/pipelines/stop', (r) => {
    expect(r.request().postDataJSON()).toEqual({ id })
    exploration.stopRequestedAt = Date.now()
    stops++
    return r.fulfill({ json: exploration })
  })
  await page.goto('/#/' + p.id + '/experiments')
  await page.getByRole('button', { name: 'Stop remaining fits' }).click()
  await expect(page.getByRole('button', { name: 'Stopping exploration…' })).toBeDisabled()
  exploration.state = 'review'
  exploration.trials[0].state = 'cancelled'
  await page.reload()
  await expect(page.getByRole('button', { name: 'Close without nomination' })).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Nominate challenger' })).toBeDisabled()
  expect(stops).toBe(1)
})

test('idle feeds slow down and hidden tabs catch up once when reopened', async ({ page }) => {
  const { p, b } = await reviewFixture(page)
  await page.clock.install()
  let vertexReads = 0
  let experimentReads = 0
  await page.route('**/api/vertex/challengers*', (route) => {
    vertexReads++
    return route.fulfill({
      json: {
        connection: {
          project: b.project,
          region: b.region,
          modelProject: p.id,
          binding: b.revision,
        },
        runs: [],
        checkedAt: Date.now(),
      },
    })
  })
  await page.route('**/api/pipelines/experiments?*', (route) => {
    experimentReads++
    return route.fulfill({ json: [] })
  })
  async function hidden(value: boolean) {
    await page.evaluate((hidden) => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: hidden ? 'hidden' : 'visible',
      })
      document.dispatchEvent(new Event('visibilitychange'))
    }, value)
  }
  await page.goto('/#/' + p.id + '/pipelines/train')
  await expect(page.getByText('Training runs will appear here after submission.')).toBeVisible()
  await page.clock.fastForward(31000)
  expect(vertexReads).toBe(1)
  await hidden(true)
  await page.clock.fastForward(180000)
  expect(vertexReads).toBe(1)
  await hidden(false)
  await expect.poll(() => vertexReads).toBe(2)
  await page.goto('/#/' + p.id + '/experiments')
  await expect(page.getByText('No explorations yet')).toBeVisible()
  await page.clock.fastForward(11000)
  expect(experimentReads).toBe(1)
  await hidden(true)
  await page.clock.fastForward(180000)
  expect(experimentReads).toBe(1)
  await hidden(false)
  await expect.poll(() => experimentReads).toBe(2)
})

test('run history labels verified validation scores separately from promotion', async ({
  page,
}) => {
  const { p, b } = await reviewFixture(page)
  const run = 'projects/' + b.number + '/locations/' + b.region + '/pipelineJobs/'
  await page.route('**/api/vertex/challengers*', (r) =>
    r.fulfill({
      json: {
        connection: {
          project: b.project,
          region: b.region,
          modelProject: p.id,
          binding: b.revision,
        },
        runs: [
          { name: run + 'older', state: 'SUCCEEDED' },
          {
            name: run + 'measured',
            state: 'SUCCEEDED',
            validation: { metric: 'roc_auc', score: 0.54333333, rows: 75 },
          },
        ],
      },
    }),
  )
  await page.goto('/#/' + p.id + '/pipelines/train')
  const history = page.getByRole('region', { name: 'Vertex run history' })
  await expect(history).toContainText('Validation ROC AUC 0.54333 · 75 validation rows')
  await expect(history.locator('.vertex-run').filter({ hasText: 'older' })).not.toContainText(
    'Validation ROC AUC',
  )
  await expect(history).not.toContainText('Held-out')
})

test('evaluator credential check is explicit and reports its result independently of training', async ({
  page,
}) => {
  const { p, b } = await reviewFixture(page)
  let checks = 0
  await page.route('**/api/vertex/evaluator-access', (r) => {
    expect(r.request().method()).toBe('POST')
    expect(r.request().postData()).toBeNull()
    checks++
    return checks === 1
      ? r.fulfill({
          status: 403,
          json: { error: 'The server credentials need permission to impersonate the evaluator.' },
        })
      : r.fulfill({ json: { binding: b.revision, evaluator: b.evaluator } })
  })
  await page.goto('/#/' + p.id + '/pipelines/train')
  await page.getByText('Training details', { exact: true }).click()
  const check = page.getByRole('button', { name: 'Check evaluator access' })
  await expect(check).toBeVisible()
  expect(checks).toBe(0)
  await check.click()
  await expect(
    page.getByRole('alert').filter({ hasText: 'impersonate the evaluator' }),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: /Train 60-day/ })).toBeEnabled()
  await check.click()
  await expect(
    page.getByRole('status').filter({ hasText: 'Credential refresh succeeded' }),
  ).toContainText(b.evaluator!)
  await expect(
    page.getByRole('alert').filter({ hasText: 'impersonate the evaluator' }),
  ).toHaveCount(0)
  expect(checks).toBe(2)
})

test('reviewing all Dev pipelines includes each enabled version and starts only on confirmation', async ({
  page,
}) => {
  const { p, cap, other } = await reviewFixture(page)
  const additional = { ...other, id: 'team-v3', version: 'v3' }
  cap.entries.push(additional, { ...other, id: 'draft', status: 'draft', reason: 'Unqualified' })
  const submissions: ExplorationRequest[] = []
  await page.route('**/api/pipelines/experiments?*', (route) => route.fulfill({ json: [] }))
  await page.route('**/api/pipelines/explore', (route) => {
    submissions.push(explorationSchema.parse(route.request().postDataJSON()))
    return route.fulfill({ json: {} })
  })
  await page.goto('/#/' + p.id + '/pipelines/train')
  await page.getByRole('link', { name: 'Review all Dev pipelines' }).click()
  const start = page.getByRole('button', { name: 'Start 3 Dev fits' })
  await expect(start).toBeEnabled()
  await expect(page.getByText('3 billable fits ·', { exact: false })).toBeVisible()
  expect(submissions).toEqual([])
  await start.click()
  await expect(page).toHaveURL(/\/experiments$/)
  expect(submissions).toHaveLength(1)
  expect(submissions[0]).toMatchObject({
    allVersions: true,
    perFamily: 1,
    versions: ['baseline', other.id, additional.id],
    review: { project: p.id, split: cap.split },
  })
})
