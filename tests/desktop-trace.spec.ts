import { test, expect } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { makeFreshWorkspace } from '../src/domain/seed'
import { recordHeldOutResult } from '../src/domain/engine'
import { registerTrainingFixture } from './training-fixture'
import { submitChallenger, challengerExample } from '../src/domain/releases'
import { proofFor } from './evidence-fixture'
import receipt from '../public/datasets/dev/patient-observations-60d.json' with { type: 'json' }
import { pipelineCapability } from '../server/pipelines'
import { devConnection } from '../server/vertex'

test('an unsupported or newly changed scoring policy sends zero billable training requests', async ({
  page,
}) => {
  const db = makeFreshWorkspace()
  const p = db.projects.find((member) => member.horizon === 60)!
  registerTrainingFixture(db, p, receipt)
  const evaluation = db.evaluations.find((e) => e.projectId === p.id)!
  evaluation.scoringId = 'scoring-v2'
  let training = 0
  await page.route('**/api/workspace', (r) => r.fulfill({ json: { db, version: 1 } }))
  await page.route('**/api/vertex/challengers*', (r) =>
    r.fulfill({
      json: {
        connection: { ...devConnection, modelProject: p.id },
        runs: [],
      },
    }),
  )
  await page.route('**/api/vertex/train?*', (r) => {
    training++
    return r.fulfill({ status: 409, json: { error: 'Unexpected training request' } })
  })
  await page.goto('/#/hospitalization-60d/pipelines/train')
  const panel = page.locator('.vertex-feed')
  await expect(panel).toContainText('requires ROC AUC and scoring-v1')
  await expect(panel.getByRole('button', { name: /Train .+ challenger/ })).toHaveCount(0)
  await expect(panel.getByRole('button', { name: 'Review evaluation policy' })).toBeVisible()
  evaluation.scoringId = 'scoring-v1'
  let reviews = 0
  await page.route('**/api/vertex/capability?*', (r) => r.fulfill({
    json: ++reviews === 1 ? pipelineCapability(db, p) : { ready: false, reason: 'The selected policy changed.' },
  }))
  await page.reload()
  await panel.getByRole('button', { name: /Train .+ challenger/ }).click()
  await expect(panel).toContainText('The selected policy changed.')
  expect(training).toBe(0)
})

test('cold desktop overview loads charts only for multiple comparable measured decisions', async ({
  browser,
}) => {
  const results = []
  for (const scenario of [
    'empty',
    'registered',
    'historical',
    'single',
    'partial comparison',
    'multiple',
  ] as const) {
    const count =
      scenario === 'empty' || scenario === 'registered'
        ? 0
        : ['multiple', 'partial comparison'].includes(scenario)
          ? 2
          : 1
    const db = makeFreshWorkspace(),
      p = db.projects.find((x) => x.horizon === 60)!
    if (scenario !== 'empty') registerTrainingFixture(db, p, receipt)
    for (let i = 0; i < count; i++) {
      const report = {
        ...challengerExample(db, p),
        pipeline_run_ref: 'trial-' + i,
        model_version_id: 'candidate-' + i,
      }
      const source = {
        uri: 'gs://test-evidence/report-' + i,
        generation: '1',
        sha256: 'a'.repeat(64),
        run: report.pipeline_run_ref,
      }
      const m = submitChallenger(db, p.id, report, 100 + i, source),
        j = db.jobs.find((j) => j.modelId === m.id)!
      recordHeldOutResult(
        db,
        j.id,
        {
          modelVersion: report.model_version_id,
          datasetId: m.training!.datasetId,
          splitId: m.training!.assignmentId,
          scoringId: 'scoring-v1',
          metric: 'roc_auc',
          score: 0.8 + i * 0.02,
          rows: 81,
          proof: proofFor(report),
        },
        1000 + i,
      )
    }
    if (scenario === 'historical') delete db.decisions[0].evidence!.challenger.measurement!.proof
    if (scenario === 'partial comparison')
      delete db.decisions[1].evidence!.incumbent!.measurement!.proof
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    try {
      const page = await context.newPage()
      const bytes: Promise<{ name: string; bytes: number }>[] = []
      page.on('response', (r) => {
        if (new URL(r.url()).pathname.endsWith('.js'))
          bytes.push(r.body().then((b) => ({ name: new URL(r.url()).pathname, bytes: b.length })))
      })
      await page.route('**/api/workspace', (r) => r.fulfill({ json: { db, version: 1 } }))
      await page.route('**/api/vertex/challengers*', (r) =>
        r.fulfill({ json: { connection: {}, runs: [] } }),
      )
      await page.goto('http://127.0.0.1:4173/#/hospitalization-60d/overview')
      await expect(
        page.getByRole('heading', { name: count ? 'Champion performance' : 'No champion yet' }),
      ).toBeVisible()
      if (scenario === 'registered') {
        const split = page.locator('.setup-split')
        await expect(split).toContainText('Training rows872')
        await expect(split).toContainText('Validation rows75')
        await expect(split).toContainText('Held-out Evaluation rows81')
        await expect(page.getByRole('heading', { name: 'Recent challengers' })).toHaveCount(0)
        await split.getByRole('button', { name: /Patient ID \+ time holdout/ }).click()
        await expect(page.getByRole('dialog')).toContainText('Published partition audit')
        await page.getByRole('button', { name: 'Close dialog' }).click()
      }
      if (scenario === 'multiple')
        await expect(page.getByRole('img', { name: /Champion scores/ })).toBeVisible()
      if (scenario === 'single' || scenario === 'partial comparison')
        await expect(page.getByRole('heading', { name: 'First comparable selection' })).toBeVisible()
      if (scenario === 'historical') {
        const panel = page.locator('.performance-card')
        await expect(panel.getByRole('heading', { name: 'Latest recorded decision' })).toBeVisible()
        await expect(panel).toContainText('Held-out ROC AUC 0.8000')
        await expect(panel).toContainText('verified holdout membership')
        await expect(panel.getByRole('img')).toHaveCount(0)
      }
      await page.waitForLoadState('networkidle')
      const requests = await Promise.all(bytes),
        charts = requests.filter((r) => /\/charts-/.test(r.name))
      expect(charts.length).toBe(scenario === 'multiple' ? 1 : 0)
      results.push({
        scenario,
        decisions: count,
        viewport: [1440, 900],
        uncompressedJavaScript: requests.reduce((v, r) => v + r.bytes, 0),
        requests,
      })
    } finally {
      await context.close()
    }
  }
  if (process.env.ML_DESKTOP_TRACE)
    await writeFile(process.env.ML_DESKTOP_TRACE, JSON.stringify(results, null, 2) + '\n')
})
