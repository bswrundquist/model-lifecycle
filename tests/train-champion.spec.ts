import { test, expect, type Page } from '@playwright/test'
import receipt60 from '../public/datasets/dev/patient-observations-60d.json' with { type: 'json' }
import receipt90 from '../public/datasets/dev/patient-observations-90d.json' with { type: 'json' }
import receipt30 from '../public/datasets/dev/patient-observations.json' with { type: 'json' }
import { challengerExample } from '../src/domain/releases'
import { makeSeed } from '../src/domain/seed'
import { atomic, persistShared, readShared, trustReceipt } from '../server/workspace'
import { verifyRelease } from '../server/releaseConsumer'
import { activeBinding } from '../src/domain/bindings'
import { resourcesFor } from '../src/domain/cloud'
import { exportHandoff } from '../src/domain/engine'
import { environmentExport, promotionKey, sourceForStage } from '../src/domain/environments'
import { activePolicy, byId } from '../src/domain/types'
import { projectLabel } from '../src/domain/families'
import { promotedDataSchema } from '../src/domain/qa'
import {
  devScore,
  judge,
  recordEnvironmentEvaluation,
  recordEnvironmentRun,
  stageRecipe,
  type EnvironmentEvaluation,
} from '../src/domain/environmentRuns'
import type { ChallengerReport } from '../src/domain/releases'
import { proofFor } from './evidence-fixture'
import { devConnection } from '../server/vertex'

async function promoteChampion(page: Page, report: ChallengerReport) {
  const outcomes: ('failed' | 'passed')[] = ['failed', 'passed', 'passed']
  await page.route('**/api/promotion/data?*', r => {
    const params = new URL(r.request().url()).searchParams
    const stage = params.get('stage')
    if (stage !== 'qa' && stage !== 'prod') throw Error('Unexpected destination')
    const { db } = readShared()
    const p = byId(db.projects, report.project_id)
    const source = sourceForStage(db, p, stage)!
    expect(params.get('decision')).toBe(source.decisionId)
    expect(params.get('qa')).toBe(source.qaId ?? '')
    const champion = exportHandoff(db, source.modelId, Date.now(), source.decisionId)
    const input = activeBinding(stage).horizons[p.id]
    const pins = promotedDataSchema.parse({ dataset: input.dataset, split: input.assignment })
    trustReceipt(promotionKey({
      projectId: p.id, stage, resources: resourcesFor(p, stage), champion, qaHandoffId: source.qaId,
    }), pins)
    return r.fulfill({ json: pins })
  })
  // Stand-ins for the Vertex run and the evaluator: they record what the server would.
  await page.route('**/api/environment/train?*', r => {
    const id = new URL(r.request().url()).searchParams.get('handoff')!
    const handoff = byId(readShared().db.environmentHandoffs ?? [], id)
    const run = {
      launchId: 'ml-ui-' + id,
      run: 'projects/' + activeBinding(handoff.stage).number + '/locations/us-central1/pipelineJobs/ml-ui-' + id,
      submittedAt: new Date().toISOString(),
      ...stageRecipe(handoff.champion, activeBinding(handoff.stage)),
    }
    const record = { launchId: run.launchId, run: run.run, submittedAt: run.submittedAt, recipe: run.recipe, parameters: run.parameters }
    atomic(() => {
      const { db } = readShared()
      recordEnvironmentRun(db, id, record)
      trustReceipt('environment-run:' + id + ':' + record.launchId, record)
      persistShared(db)
    })
    return r.fulfill({ json: record })
  })
  await page.route('**/api/environment/run?*', r =>
    r.fulfill({ json: { state: 'SUCCEEDED', validation: { score: 0.71, rows: 1200 } } }),
  )
  await page.route('**/api/environment/evaluate?*', r => {
    const id = new URL(r.request().url()).searchParams.get('handoff')!
    const outcome = outcomes.shift()!
    let evaluation: EnvironmentEvaluation | undefined
    atomic(() => {
      const { db } = readShared()
      const handoff = byId(db.environmentHandoffs ?? [], id)
      const p = byId(db.projects, handoff.projectId)
      const policy = activePolicy(db, p)
      const score = outcome === 'passed' ? 0.72 : 0.4
      const incumbent = undefined
      const measurement = {
        ...handoff.champion.selection.evidence!.challenger!.measurement!,
        modelVersion: report.model_version_id + '-' + handoff.stage + '-' + id,
        score,
        proof: proofFor(report),
      }
      evaluation = {
        ...judge(policy, handoff.stage, score, incumbent),
        ...(outcome === 'failed' && { outcome, reason: 'Fails the champion rule in this test.' }),
        metric: policy.metric,
        measurement,
        dev: devScore(handoff.champion),
        recorded_at: new Date().toISOString(),
      }
      recordEnvironmentEvaluation(db, id, evaluation)
      trustReceipt('environment-evaluation:' + id, evaluation)
      persistShared(db)
    })
    return r.fulfill({ json: evaluation })
  })
  await page.route('**/api/release/verify', r => {
    const payload = r.request().postDataJSON()
    verifyRelease(readShared().db, payload.handoff_id, payload)
    return r.fulfill({ json: { verified: true, handoff: payload.handoff_id } })
  })

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Promotion' }).click()
  await page.getByRole('region', { name: 'QA stage' }).getByRole('button', { name: /Prepare QA handoff/ }).click()
  const dialog = page.getByRole('dialog')
  const panel = dialog.getByRole('region', { name: 'Train and evaluate in QA' })
  await expect(panel).toContainText('retrains the champion')
  await panel.getByRole('button', { name: 'Train in QA' }).click()
  await panel.getByRole('button', { name: 'Evaluate in QA' }).click()
  await expect(dialog).toContainText('QA failed')
  await expect(dialog.getByRole('button', { name: /Prepare Prod handoff/ })).toHaveCount(0)
  await dialog.getByRole('button', { name: /Prepare QA handoff/ }).click()
  await dialog.getByRole('button', { name: 'Train in QA' }).click()
  await dialog.getByRole('button', { name: 'Evaluate in QA' }).click()
  await expect(dialog).toContainText('QA passed')
  await dialog.getByRole('button', { name: /Prepare Prod handoff/ }).click()
  await expect(dialog.getByRole('button', { name: 'Verify release handoff' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Train in Prod' }).click()
  await dialog.getByRole('button', { name: 'Evaluate in Prod' }).click()
  await expect(dialog).toContainText('Prod passed')
  await dialog.getByRole('button', { name: 'Verify release handoff' }).click()
  await expect(dialog).toContainText('matches the QA and Prod evaluations')
  await page.reload()
  await expect(dialog).toContainText('Prod passed')
  await expect(dialog.getByText('Report the release from the release workflow')).toBeVisible()

  // The release workflow reports the deployment to the real endpoint, which verifies the handoff again.
  const prod = readShared().db.environmentHandoffs!.findLast((h) => h.stage === 'prod')!
  const handoff = JSON.parse(JSON.stringify(environmentExport(readShared().db, prod.projectId, prod.id)))
  const reportRelease = (body: unknown) =>
    page.evaluate(async (payload) => {
      const response = await fetch('/api/release/record', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Model-Lifecycle': 'workspace' },
        body: JSON.stringify(payload),
      })
      return { status: response.status, body: await response.json() }
    }, body)
  const tampered = { ...handoff, evaluation: { ...handoff.evaluation, score: 0.99 } }
  expect((await reportRelease({ handoff: tampered, serving_ref: 'endpoints/ui', released_by: 'ci' })).status).toBe(400)
  const backdated = await reportRelease({ handoff, serving_ref: 'endpoints/ui', released_by: 'ci', released_at: '2020-01-01T00:00:00Z' })
  expect(backdated.body.error).toMatch(/earlier than the Prod evaluation/)
  const malformed = await reportRelease({ handoff: { ...handoff, kind: undefined }, serving_ref: 'endpoints/ui', released_by: 'ci' })
  expect(malformed.status).toBe(400)
  expect(malformed.body.error).not.toMatch(/Send handoff/)
  expect(malformed.body.error).toMatch(/^The handoff does not match the exported format: kind /)
  const recorded = await reportRelease({ handoff, serving_ref: 'endpoints/ui-' + prod.projectId, released_by: 'release-ci' })
  expect(recorded.status).toBe(200)
  expect(recorded.body.release.servingRef).toBe('endpoints/ui-' + prod.projectId)
  const again = await reportRelease({ handoff, serving_ref: 'endpoints/other', released_by: 'release-ci' })
  expect(again.body.error).toMatch(/already recorded/)
  await page.reload()
  const release = dialog.getByRole('region', { name: 'Release' })
  await expect(release).toContainText('Serving in Prod')
  await expect(release).toContainText('endpoints/ui-' + prod.projectId)
  await expect(release).toContainText('release-ci')
}

for (const receipt of [receipt30, receipt60, receipt90]) {
  const { project, prediction_horizon_days: days, target } = receipt.snapshot
  test(`register, train, measure and promote an independent ${days}-day champion`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const seeded = makeSeed()
    const split = receipt.assignments.find((a) => a.method === 'patient_time')!
    const datasetId = 'gcs-dataset-' + receipt.dataset.sha256
    const splitId = 'gcs-split-' + split.id
    const run = 'projects/100000000001/locations/us-central1/pipelineJobs/ui-test-' + days
    const report = {
      ...challengerExample(seeded, seeded.projects[0]),
      project_id: project,
      pipeline_run_ref: run,
      name: 'UI test centroid',
      model_version_id: 'centroid-ui-test-' + days,
      training_data: {
        dataset_version_id: datasetId,
        split_version_id: splitId,
        target,
        prediction_horizon_days: days,
      },
    }
    report.runtime.framework = 'nearest-centroid'
    const nominated = {
                    run,
                    recipe: { id:'registered', name:'Centroid', owner:'Data science', version:'v1', source:'Built-in', family:'nearest-centroid',
                      template:activeBinding('dev').template, digest:activeBinding('dev').template.split(':').at(-1)! },
                    uri: devConnection.root + 'ui-test/challenger',
                    generation: '1',
                    sha256: 'a'.repeat(64),
                  }
    trustReceipt('nominee:' + run, {source:nominated, report})
    let launches = 0
    await page.route('**/api/dataset-snapshots*', (r) =>
      r.fulfill({ json: { receipts: [], next: 0, more: false } }),
    )
    await page.route('**/api/vertex/train?*', (r) => {
      expect(r.request().method()).toBe('POST')
      const params = new URL(r.request().url()).searchParams
      expect(params.get('project')).toBe(project)
      expect(params.get('version')).toBe('baseline-' + devConnection.binding)
      expect(params.get('dataset')).toBe(datasetId)
      expect(params.get('split')).toBe(splitId)
      const id = params.get('id')
      expect(id).toMatch(/^ml-ui-/)
      launches++
      return r.fulfill({ json: { id, binding: devConnection.binding } })
    })
    await page.route('**/api/vertex/challengers*', (r) =>
      r.fulfill({
        json: {
          connection: { ...devConnection, modelProject: project },
          checkedAt: Date.now(),
          runs: launches
            ? [
                {
                  name: run,
                  state: 'SUCCEEDED',
                  report,
                  source: nominated,
                },
              ]
            : [],
        },
      }),
    )
    await page.route('**/api/vertex/evaluate?*', (r) => {
      expect(new URL(r.request().url()).searchParams.get('project')).toBe(project)
      expect(new URL(r.request().url()).searchParams.get('run')).toBe(run)
      const measured = {
        proof: proofFor(report),
        modelVersion: report.model_version_id,
        datasetId,
        splitId,
        scoringId: 'scoring-v1',
        metric: 'roc_auc',
        rows: split.audit.counts.held_out_evaluation.rows,
        score: 0.6590354261008926,
      }
      trustReceipt('measurement:' + measured.proof.report.uri, measured)
      return r.fulfill({ json: measured })
    })
    await page.goto('/')
    const nav = page.getByRole('navigation', { name: 'Main navigation' })
    const outcome = page.getByRole('region', { name: 'All-cause admission' })
    const projectName = projectLabel(seeded.projects.find((p) => p.id === project)!)
    await outcome.getByRole('link', { name: projectName, exact: true }).click()
    await expect(page.getByRole('button', { name: days + ' days', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await page.getByRole('button', { name: 'Prepare data' }).click()
    const workflow = page.getByRole('list', { name: 'Data preparation steps' })
    await workflow.getByRole('link', { name: 'Browse source data' }).click()
    await page.getByRole('link', { name: 'Continue to datasets' }).click()
    await workflow.getByRole('button', { name: 'Use published dataset' }).click()
    await page.getByRole('button', { name: 'Use dataset and review holdout' }).click()
    const form = page.getByRole('dialog')
    await expect(form.getByLabel('Patient holdout method')).toContainText('Patient ID + time')
    await expect(form.getByRole('row', { name: /Held-out Evaluation/ })).toContainText(
      String(split.audit.counts.held_out_evaluation.patients),
    )
    await expect(form).toContainText('Validation and held-out evaluation share 0 patients')
    expect(launches).toBe(0)
    await form.getByRole('button', { name: 'Use this holdout' }).click()
    await expect(page.locator('.vertex-feed')).toContainText('Hospitalization baseline · v1 · Built-in')
    await page
      .getByRole('button', { name: `Train ${days}-day all-cause admission challenger`, exact: true })
      .click()
    await page.getByRole('link', { name: report.name, exact: true }).click()
    await page.getByRole('button', { name: 'Evaluate on held-out data' }).click()
    await expect(page.getByRole('dialog')).toContainText('First champion selected')
    await page.getByRole('button', { name: 'Close dialog' }).click()
    await page.reload()
    await nav.getByRole('button', { name: 'Overview', exact: true }).click()
    await page.getByRole('button', { name: 'Copy Champion Info' }).click()
    await expect(page.getByRole('dialog').locator('pre')).toContainText(report.model_version_id)
    await expect(page.getByRole('dialog').locator('pre')).toContainText('0.6590354261008926')
    await page.getByRole('button', { name: 'Close dialog' }).click()
    await page.getByRole('region', { name: 'Prediction question' }).getByRole('link', { name: 'Hospitalization Risk' }).click()
    const member = outcome
      .getByRole('row')
      .filter({ has: page.getByRole('link', { name: projectName, exact: true }) })
    await expect(member).toContainText(report.name)
    await member.getByRole('link', { name: projectName, exact: true }).click()
    for (const other of [30, 60, 90].filter((n) => n !== days)) {
      await page.getByRole('button', { name: other + ' days', exact: true }).click()
      await expect(page).toHaveURL((url) => url.hash === '#/hospitalization-' + other + 'd/overview')
      const copy = page.getByRole('button', { name: 'Copy Champion Info' })
      await expect(copy.or(page.getByRole('heading', { name: 'No champion yet' }))).toBeVisible()
      if (await copy.isVisible()) {
        await copy.click()
        const exported = JSON.parse(await page.getByRole('dialog').locator('pre').innerText())
        expect(exported.project_id).toBe('hospitalization-' + other + 'd')
        expect(exported.pipeline_model_version_id).not.toBe(report.model_version_id)
        await page.getByRole('button', { name: 'Close dialog' }).click()
      }
    }
    expect(launches).toBe(1)
    if (days === 30) {
      await page.goto('/#/' + project + '/environments')
      await promoteChampion(page, report)
    }
  })
}
