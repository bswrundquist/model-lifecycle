import { expect, test } from '@playwright/test'
import receipt from '../public/datasets/dev/patient-observations-60d.json' with { type: 'json' }
import receipt90 from '../public/datasets/dev/patient-observations-90d.json' with { type: 'json' }
import { recordHeldOutResult } from '../src/domain/engine'
import { registerTrainingFixture } from './training-fixture'
import { challengerExample, submitChallenger } from '../src/domain/releases'
import { makeFreshWorkspace } from '../src/domain/seed'
import { proofFor } from './evidence-fixture'

test('a new family can register a receipt and activate its single chronological split in one visit', async ({ page }) => {
  const projectId = 'post-discharge-followup'
  const publication = structuredClone(receipt)
  const datasetHash = 'f'.repeat(64)
  const splitHash = 'e'.repeat(64)
  publication.snapshot.project = projectId
  publication.dataset.uri = publication.dataset.uri.replace(publication.dataset.sha256, datasetHash)
  publication.dataset.sha256 = datasetHash
  const chronological = publication.assignments.find(a => a.method === 'time')!
  chronological.manifest.uri = chronological.manifest.uri.replace(chronological.id, splitHash)
  chronological.id = splitHash
  publication.assignments = [chronological]
  const bytes = JSON.stringify(publication).replaceAll('hospitalization-60d', projectId)

  await page.goto('/#/projects')
  await page.getByRole('main').getByRole('button', { name: 'Create Project' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Project name', { exact: true }).fill('Post-discharge follow-up')
  await dialog.getByLabel('Model family (optional)').fill('Care transitions')
  await dialog.getByLabel('Outcome', { exact: true }).fill('Admission')
  await dialog.getByText('Connect an existing dataset or pipeline').click()
  const upload = dialog.getByLabel('Start from a registration receipt')
  await upload.setInputFiles({ name: 'wrong-project.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(receipt)) })
  await expect(dialog.getByRole('alert')).toContainText('existing project')
  await upload.setInputFiles({ name: 'followup.json', mimeType: 'application/json', buffer: Buffer.from(bytes) })
  await expect(dialog.getByLabel('Project ID (optional)')).toHaveValue(projectId)
  await expect(dialog.getByLabel('Prediction target')).toHaveValue(publication.snapshot.target)
  await expect(dialog.getByLabel('Prediction horizon (days)')).toHaveValue('60')
  await dialog.getByRole('button', { name: 'Create Project' }).click()
  await expect(dialog.getByRole('heading', { name: 'Chronological holdout' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Set up evaluation with this split' }).click()
  await expect(dialog.getByLabel('Saved split assignment')).toHaveValue('gcs-split-' + splitHash)
  await dialog.getByRole('button', { name: 'Save Evaluation Version' }).click()
  await expect(dialog).toContainText('scoring-v1')
  await page.goto('/#/' + projectId + '/overview')
  const workflow = page.getByRole('navigation', { name: 'Project workflow' })
  await expect(workflow.getByRole('link', { name: /Data & split/ })).toContainText('Chronological holdout')
  await workflow.getByRole('button', { name: /Import trained model/ }).click()
  await expect(dialog).toContainText(projectId)
})

test('custom models open in two independent browsers and missing routes never poll another model', async ({
  browser,
}) => {
  const contexts = await Promise.all([browser.newContext(), browser.newContext()])
  try {
    const [author, reviewer] = await Promise.all(contexts.map((c) => c.newPage()))
    const base = 'http://127.0.0.1:4173/'
    await author.goto(base + '#/hospitalization-90d/overview')
    await author.getByRole('button', { name: 'Add outcome or horizon' }).click()
    const form = author.getByRole('dialog')
    await expect(form.getByLabel('Prediction horizon (days)')).toHaveValue('90')
    await form.getByLabel('Problem type').selectOption('Regression')
    await expect(form.getByLabel('Prediction horizon (days)')).toHaveValue('90')
    await form.getByLabel('Problem type').selectOption('Binary classification')
    await form.getByLabel('Project name', { exact: true }).fill('Review cohort')
    await form.getByLabel('Outcome', { exact: true }).fill('Readmission')
    await form.getByLabel('Prediction target').fill('readmission_90d')
    await form.getByRole('button', { name: 'Create Project' }).click()
    await expect(author).toHaveURL(/project-[a-f0-9-]+\/overview$/)
    await reviewer.goto(author.url())
    await expect(reviewer.getByRole('heading', { level: 1, name: 'Review cohort' })).toBeVisible()
    await expect(
      reviewer.getByRole('button', { name: 'Select model project · Review cohort' }),
    ).toBeVisible()
    await expect(
      reviewer.getByRole('region', { name: 'Prediction question' }).getByLabel('Outcome'),
    ).toHaveValue('Readmission')
    await expect(reviewer.getByRole('button', { name: 'Import pipeline report' }).first()).toBeVisible()
    const calls: string[] = []
    reviewer.on('request', (r) => {
      if (/\/api\/(vertex|dataset-snapshots)/.test(r.url())) calls.push(r.url())
    })
    await reviewer.goto(base + '#/missing-cohort/decisions/missing')
    await expect(reviewer.getByRole('heading', { name: 'Model project unavailable' })).toBeVisible()
    await reviewer.goto(base + '#/hospitalization-90d/decisions/missing')
    await expect(reviewer.getByRole('heading', { name: 'Decision unavailable' })).toBeVisible()
    expect(calls).toEqual([])
  } finally {
    await Promise.all(contexts.map((c) => c.close()))
  }
})

test('a demo project keeps its identity when its family and project names are corrected', async ({
  page,
}) => {
  const originalFamily = 'Peritoneal Dialysis'
  const correctFamily = 'Modality Change'
  const demo = '/?workspace=demo'
  await page.goto(demo + '#/projects')
  await page.getByRole('main').getByRole('button', { name: 'Create Project' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Model family (optional)').fill(originalFamily)
  await dialog.getByLabel('Project name', { exact: true }).fill(correctFamily)
  await dialog.getByLabel('Outcome', { exact: true }).fill('pd_change')
  await dialog.getByLabel('Prediction target').fill('pd_change')
  await dialog.getByRole('button', { name: 'Create Project' }).click()
  await expect(page.getByRole('heading', { level: 1, name: correctFamily })).toBeVisible()
  const projectHash = new URL(page.url()).hash
  const familyTab = await page.context().newPage()
  await familyTab.goto(demo + '#/families/' + encodeURIComponent(originalFamily))
  await expect(familyTab.getByRole('heading', { name: originalFamily, level: 1 })).toBeVisible()
  await expect(familyTab.getByRole('link', { name: correctFamily + ' · 30 days', exact: true })).toHaveAttribute(
    'href',
    projectHash,
  )
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('button', { name: 'Project Settings' })
    .click()
  await page.getByRole('button', { name: 'Edit names' }).click()
  await expect(dialog.getByLabel('Project name', { exact: true })).toHaveValue(correctFamily)
  await dialog.getByLabel('Model family (optional)').fill(correctFamily)
  await dialog.getByLabel('Project name', { exact: true }).fill(originalFamily)
  await expect(dialog.getByLabel('Outcome', { exact: true })).toHaveValue('pd_change')
  await dialog.getByRole('button', { name: 'Save names' }).click()
  await expect(dialog).toHaveCount(0)
  const familyHash = '#/families/' + encodeURIComponent(correctFamily)
  await expect(familyTab).toHaveURL((url) => url.hash === familyHash)
  await familyTab.reload()
  await expect(
    // The sidebar stays on the model project the person last opened, here the renamed family's only project.
    familyTab.getByRole('button', { name: /^Select model project · / }),
  ).toBeVisible()
  await expect(familyTab.getByRole('heading', { level: 1, name: correctFamily })).toBeVisible()
  const row = familyTab
    .getByRole('row')
    .filter({ has: familyTab.getByRole('link', { name: originalFamily + ' · 30 days', exact: true }) })
  await expect(row).toContainText('30 days · pd_change')
  await expect(row).toContainText('No champion yet')
  await row.getByRole('link', { name: originalFamily + ' · 30 days', exact: true }).click()
  await expect(familyTab).toHaveURL((url) => url.hash === projectHash)
  await expect(familyTab.getByRole('heading', { level: 1, name: originalFamily })).toBeVisible()
  await expect(
    familyTab.getByRole('button', { name: 'Select model project · Peritoneal Dialysis' }),
  ).toBeVisible()
  await familyTab
    .getByRole('region', { name: 'Prediction question' })
    .getByRole('link', { name: correctFamily })
    .click()
  await expect(familyTab).toHaveURL((url) => url.hash === familyHash)
  await familyTab.getByRole('banner').getByRole('button', { name: 'Workspace', exact: true }).click()
  await expect(familyTab.getByRole('link', { name: correctFamily, exact: true })).toHaveAttribute(
    'href',
    familyHash,
  )
  await expect(familyTab.getByRole('link', { name: originalFamily, exact: true })).toHaveCount(0)
})

test('family links group outcomes, preserve empty horizons and support direct entry and Back', async ({
  page,
}) => {
  const db = makeFreshWorkspace()
  const family = 'Care / Follow-up #1'
  for (const project of db.projects) project.family = family
  db.projects.find((p) => p.horizon === 90)!.outcome = 'Unplanned admission'
  registerTrainingFixture(db, db.projects.find((p) => p.horizon === 60)!, receipt)
  await page.route('**/api/workspace', (r) => r.fulfill({ json: { db, version: 1 } }))
  const calls: string[] = []
  page.on('request', (r) => {
    if (/\/api\/(vertex|dataset-snapshots)/.test(r.url())) calls.push(r.url())
  })
  await page.goto('/')
  const familyRoute = '#/families/' + encodeURIComponent(family)
  await expect(page).toHaveURL((url) => url.hash === familyRoute)
  await expect(page.getByRole('heading', { name: family, exact: true })).toBeVisible()
  const outcome = page.getByRole('region', { name: 'All-cause admission' })
  await expect(outcome.getByRole('rowheader')).toHaveCount(2)
  await expect(outcome.getByRole('row').filter({ hasText: 'hospitalized_60d' })).toContainText(
    '1 registered snapshot',
  )
  await expect(outcome.getByRole('row').filter({ hasText: 'hospitalized_30d' })).not.toContainText(
    'registered snapshot',
  )
  await expect(
    page.getByRole('region', { name: 'Unplanned admission' }).getByRole('rowheader'),
  ).toHaveCount(1)
  await outcome.getByRole('link', { name: 'Hospitalization Risk · 30 days', exact: true }).click()
  const main = page.getByRole('main')
  await expect(main.getByRole('heading', { name: 'No champion yet' })).toBeVisible()
  await expect(main.getByRole('button', { name: 'Prepare data' })).toBeVisible()
  await expect(main.getByRole('table')).toHaveCount(0)
  await expect(main.getByRole('heading', { name: 'Champion performance' })).toHaveCount(0)
  await page.goBack()
  await page.reload()
  await expect(outcome.getByRole('rowheader')).toHaveCount(2)
  await page.getByRole('banner').getByRole('button', { name: 'Workspace', exact: true }).click()
  await page.getByRole('link', { name: family, exact: true }).click()
  await expect(page).toHaveURL((url) => url.hash === familyRoute)
  await page.goto('/#/families/Unknown')
  await expect(page.getByRole('heading', { name: 'Model family unavailable' })).toBeVisible()
  expect(calls).toEqual([])
})

test('an empty model opens registration directly from splits, evaluations and challengers', async ({
  page,
}) => {
  const db = makeFreshWorkspace()
  const writes: string[] = []
  await page.route('**/api/workspace', (route) => {
    if (route.request().method() !== 'GET') writes.push(route.request().method())
    return route.fulfill({ json: { db, version: 1 } })
  })
  await page.goto('/#/hospitalization-30d/data')
  for (const tab of ['Datasets', 'Saved splits', 'Evaluation versions']) {
    await page.getByRole('button', { name: tab, exact: true }).click()
    await expect(page.getByRole('table')).toHaveCount(0)
    await page.getByRole('button', { name: 'Register Dataset', exact: true }).click()
    await expect(page.getByRole('dialog')).toContainText('Load six-month GCS dataset')
    await page.getByRole('button', { name: 'Close dialog' }).click()
  }
  await page.getByRole('button', { name: 'Models', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'No challengers yet' })).toBeVisible()
  await expect(page.getByLabel('Champion decision', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Prepare data' }).click()
  await page.getByRole('button', { name: 'Use published dataset' }).click()
  await expect(
    page.getByRole('dialog').getByRole('button', { name: 'Use dataset and review holdout' }),
  ).toBeVisible()
  expect(writes).toEqual([])
})

test('family rows open their own work and explain the evidence needed for a historical QA handoff', async ({
  page,
}) => {
  const db = makeFreshWorkspace()
  for (const input of [receipt, receipt90]) {
    const p = db.projects.find((member) => member.id === input.snapshot.project)!
    registerTrainingFixture(db, p, input)
    const report = challengerExample(db, p)
    const source = {
      run: report.pipeline_run_ref,
      uri: 'gs://evidence/train',
      generation: '1',
      sha256: 'c'.repeat(64),
    }
    const model = submitChallenger(db, p.id, report, 100, source)
    const job = db.jobs.find((j) => j.modelId === model.id)!
    recordHeldOutResult(db, job.id, {
      modelVersion: report.model_version_id,
      datasetId: model.training!.datasetId,
      splitId: model.training!.assignmentId,
      scoringId: 'scoring-v1',
      metric: 'roc_auc',
      rows: 81,
      score: p.horizon === 60 ? 0.8 : 0.7844387755102041,
      proof: proofFor(report),
    })
    if (p.horizon === 60) {
      db.decisions[0].historical = true
      delete db.decisions[0].evidence!.challenger.measurement!.proof
    } else {
      submitChallenger(db, p.id, { ...challengerExample(db, p, 'retry'), name: 'Pending 90-day model' })
    }
  }
  const writes: string[] = []
  await page.route('**/api/**', (r) => {
    if (r.request().method() !== 'GET') writes.push(r.request().url())
    if (new URL(r.request().url()).pathname === '/api/workspace')
      return r.fulfill({ json: { db, version: 1 } })
    return r.fulfill({ json: { connection: {}, runs: [], receipts: [] } })
  })
  await page.goto('/')
  const table = page.getByRole('table', { name: 'All-cause admission horizons' })
  const row = (days: number) =>
    table
      .getByRole('row')
      .filter({ has: page.getByText('hospitalized_' + days + 'd', { exact: true }) })
  await expect(row(30)).toContainText('No selection score')
  await expect(row(60)).toContainText('0.8000 ROC AUC')
  await expect(row(60)).toContainText('62 patients · 25 positives')
  await expect(row(90)).toContainText('0.7844 ROC AUC')
  await expect(row(90)).toContainText('62 patients · 32 positives')
  await expect(row(90)).toContainText('1 pending challenger')
  await page.getByText('5 shared predictor columns', { exact: false }).click()
  await expect(
    page.getByRole('list', { name: 'Predictor columns for 60 days, 90 days' }).getByRole('listitem'),
  ).toHaveCount(5)
  const pending = db.models.find((m) => m.name === 'Pending 90-day model')!
  await row(90).getByRole('link', { name: 'Review challenger' }).click()
  await expect(page.getByRole('dialog')).toContainText('Pending 90-day model')
  await expect(page).toHaveURL((url) => url.hash === '#/hospitalization-90d/challengers/' + pending.id)
  await page.reload()
  await expect(page.getByRole('dialog')).toContainText('Pending 90-day model')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('main')).toBeFocused()
  await page.goBack()
  await row(30).getByRole('button', { name: 'Prepare data' }).click()
  await expect(page.getByRole('list', { name: 'Data preparation steps' })).toBeVisible()
  await expect(page).toHaveURL(/hospitalization-30d\/data$/)
  await page.goBack()
  await row(60).getByRole('link', { name: 'View promotion' }).click()
  const qa = page.getByRole('region', { name: 'QA stage' })
  await expect(qa.getByRole('heading', { name: 'Awaiting verified decision' })).toBeVisible()
  await expect(qa).toContainText('Revision 1 selected in Dev')
  await expect(qa.getByRole('button', { name: /Prepare QA/ })).toHaveCount(0)
  await qa.getByRole('button', { name: 'View Dev decision' }).click()
  await expect(page.getByRole('dialog')).toContainText('0.8000')
  expect(writes).toEqual([])
})

test('challenger and saved split links reopen exact records across browsers and preserve nested navigation', async ({
  browser,
}) => {
  const db = makeFreshWorkspace()
  const project = db.projects.find((p) => p.horizon === 90)!
  registerTrainingFixture(db, project, receipt90)
  const example = challengerExample(db, project)
  const older = submitChallenger(db, project.id, { ...example, name: 'Same name' })
  const model = submitChallenger(db, project.id, {
    ...example,
    name: 'Same name',
    pipeline_run_ref: 'second-review-run',
    model_version_id: 'second-review-bundle',
  })
  const split = db.assignments.find((a) => a.id === model.training?.assignmentId)!
  const base = 'http://127.0.0.1:4173/'
  const projectUrl = base + '#/' + project.id
  const modelUrl = projectUrl + '/challengers/' + model.id
  const splitUrl = projectUrl + '/data/splits/' + split.id
  const contexts = await Promise.all([browser.newContext(), browser.newContext()])
  const writes: string[] = []
  try {
    for (const c of contexts) {
      await c.route('**/api/**', (r) => {
        if (r.request().method() !== 'GET') writes.push(r.request().url())
        if (new URL(r.request().url()).pathname === '/api/workspace')
          return r.fulfill({ json: { db, version: 1 } })
        return r.fulfill({ json: { connection: {}, runs: [], receipts: [] } })
      })
    }
    await contexts[0].grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: new URL(base).origin,
    })
    const [author, reviewer] = await Promise.all(contexts.map((c) => c.newPage()))
    await author.goto(projectUrl + '/challengers')
    const names = author.getByRole('link', { name: 'Same name', exact: true })
    await expect(names).toHaveCount(2)
    const target = names.and(author.locator(`[href$="/${model.id}"]`))
    await expect(target).toHaveAttribute('href', new URL(modelUrl).hash)
    await target.click()
    const detail = author.getByRole('dialog')
    await expect(detail).toContainText('second-review-bundle')
    await expect(author).toHaveURL(modelUrl)
    await detail.getByRole('button', { name: 'Copy link' }).click()
    const copied = await author.evaluate(() => navigator.clipboard.readText())
    expect(copied).toBe(modelUrl)
    await author.evaluate(
      ({ projectId, modelId }) => {
        history.replaceState(
          { model: projectId, panels: [{ type: 'release', id: modelId }] },
          '',
          '#/' + projectId + '/challengers',
        )
      },
      { projectId: project.id, modelId: model.id },
    )
    await author.reload()
    await expect(author).toHaveURL(modelUrl)
    await reviewer.goto(copied)
    await expect(reviewer.getByRole('dialog')).toContainText('second-review-bundle')
    await reviewer.goto(projectUrl + '/challengers/' + older.id)
    await expect(reviewer.getByRole('dialog')).toContainText(older.pipelineVersion!)
    const lineage = detail.getByRole('link', { name: /Patient ID \+ time holdout/ })
    await expect(lineage).toHaveAttribute('href', new URL(splitUrl).hash)
    await lineage.click()
    await expect(author).toHaveURL(splitUrl)
    await author.reload()
    await expect(detail).toContainText(split.generation)
    await detail.getByRole('button', { name: 'Back to previous detail' }).click()
    await expect(author).toHaveURL(modelUrl)
    await expect(detail).toContainText('second-review-bundle')
    await author.goForward()
    await expect(detail).toContainText(split.id)
    await detail.getByRole('button', { name: 'Copy link' }).click()
    const copiedSplit = await author.evaluate(() => navigator.clipboard.readText())
    expect(copiedSplit).toBe(splitUrl)
    await reviewer.goto(copiedSplit)
    const received = reviewer.getByRole('dialog')
    await expect(received).toContainText(split.generation)
    await expect(received.getByRole('button', { name: 'Back to previous detail' })).toHaveCount(0)
    await reviewer.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: undefined })
    })
    await received.getByRole('button', { name: 'Copy link' }).click()
    await expect(received.getByRole('textbox', { name: 'Saved split link to copy' })).toHaveValue(
      splitUrl,
    )
    await received.getByRole('button', { name: 'Close dialog' }).click()
    await expect(reviewer).toHaveURL(projectUrl + '/data/splits')
    await expect(reviewer.getByRole('button', { name: 'Saved splits' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await expect(reviewer.locator(`a[href="${new URL(splitUrl).hash}"]`)).toBeVisible()
    const poll: string[] = []
    reviewer.on('request', (r) => {
      if (/\/api\/(vertex|dataset-snapshots)/.test(r.url())) poll.push(r.url())
    })
    for (const [route, heading] of [
      [modelUrl.replace(project.id, 'hospitalization-30d'), 'Challenger unavailable'],
      [splitUrl.replace(project.id, 'hospitalization-30d'), 'Saved split unavailable'],
      [projectUrl + '/data/splits/missing', 'Saved split unavailable'],
    ]) {
      await reviewer.goto(route)
      await expect(reviewer.getByRole('heading', { name: heading })).toBeVisible()
    }
    expect(poll).toEqual([])
    await reviewer.getByRole('link', { name: 'Open saved splits' }).click()
    await expect(reviewer.getByRole('button', { name: 'Saved splits' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(writes).toEqual([])
  } finally {
    await Promise.all(contexts.map((c) => c.close()))
  }
})

test('family release stages survive refresh and keep saved reference scores separate from workspace champions', async ({ page }) => {
  const db = makeFreshWorkspace()
  await page.route('**/api/workspace', (route) => route.fulfill({ json: { db, version: 1 } }))
  // Reference metrics are read from bundled records. Opening them never starts a replay or fit.
  const cloudWrites: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && /\/api\/(?:vertex|model-verification|dev-inference)/.test(request.url()))
      cloudWrites.push(request.url())
  })
  await page.route('**/api/dev-inference/60d*', (route) => route.fulfill({ json: {
    status: 'reference', version: 'reference-centroid', expected: 299, image: 'image@sha256:abc',
    day: '2026-10-29', tableUrl: 'https://console.cloud.google.com/bigquery', canReplay: false,
  } }))
  await page.goto('/')
  const stages = page.getByRole('group', { name: 'Release stage' })
  const table = page.getByRole('table', { name: 'All-cause admission horizons' })
  await stages.getByRole('button', { name: /Quality assurance/ }).click()
  await expect(page).toHaveURL(/\/qa$/)
  await expect(table.getByText('No QA handoff yet')).toHaveCount(3)
  await page.reload()
  await expect(stages.getByRole('button', { name: /Quality assurance/ })).toHaveAttribute('aria-pressed', 'true')
  await stages.getByRole('button', { name: /Production/ }).click()
  await expect(table.getByText('No Prod handoff yet')).toHaveCount(3)
  await page.goBack()
  await expect(table.getByText('No QA handoff yet')).toHaveCount(3)
  await page.getByRole('region', { name: 'Reference runs' }).getByRole('link', { name: /60-day reference/ }).click()
  await expect(page).toHaveURL(/60d\/verification\/reference$/)
  await expect(page.locator('.recorded-measurement')).toContainText('0.8000')
  await expect(page.getByRole('region', { name: 'Workspace inventory' })).toContainText('0 models')
  expect(cloudWrites).toEqual([])
})

test('migration names the handoffs whose unrecorded results the server removed, until dismissed', async ({ page }) => {
  const db = makeFreshWorkspace()
  const projectId = db.projects[0].id
  db.environmentHandoffs = [{ id: 'handoff-kept', projectId, stage: 'qa', createdAt: 0 } as never]
  let migrated = false
  await page.route('**/api/workspace/migrate', (r) => {
    migrated = true
    return r.fulfill({ json: { version: 2, db, stripped: ['handoff-kept', 'handoff-gone'] } })
  })
  await page.route('**/api/workspace', (r) => r.fulfill({ json: { db, version: migrated ? 2 : 1 } }))
  await page.addInitScript((raw) => {
    if (!localStorage.getItem('model-lifecycle.migration.v3')) localStorage.setItem('model-lifecycle.workspace.v2', raw)
  }, JSON.stringify(makeFreshWorkspace()))
  await page.goto('/#/' + projectId + '/overview')
  const notice = page.getByRole('alert').filter({ hasText: 'Imported browser history included results' })
  await expect(notice).toContainText('removed from 2 handoffs: handoff-kept, handoff-gone')
  await expect(notice.getByRole('link', { name: 'handoff-kept' })).toBeVisible()
  await page.reload()
  await expect(notice).toBeVisible()
  await notice.getByRole('button', { name: 'Dismiss' }).click()
  await expect(notice).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await expect(notice).toHaveCount(0)
})
