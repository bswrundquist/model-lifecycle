// Live checks. Only submit and select can change synthetic model state.
// Preserve the private evidence directory between stages, including after a lost response.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { contracts } from '../server/workbench/schemas.ts'
import { loopback } from '../server/workbench/desktop.ts'
import { href } from '../src/workbench/navigation.ts'
import { connectDesktop } from './desktop.ts'
import { verifyRules } from './check-rules.mjs'

const [mode, dir, environment] = process.argv.slice(2)
const all = ['dev', 'qa', 'prod']
const models = ['admission', 'state', 'utilization']
const task = { admission: 'binary', state: 'multiclass', utilization: 'regression' }
const expected = '76f37e5fb6725a35c55026b2843d281ff7ea704d'
const project = 'ml-lifecycle-dev'
const region = 'us-central1'
const model = 'admission'
const scope = { model, environment }
const recorded = JSON.parse(
  await readFile(new URL('../docs/workbench/evidence/quality-gcp.json', import.meta.url), 'utf8'),
)
const devId = recorded.history.id
const environmentsOnly = ['matrix', 'history', 'rules', 'revisit', 'sources'].includes(mode)
assert.ok(
  dir &&
    (environmentsOnly
      ? !environment
      : ['submit', 'observe', 'inspect', 'select'].includes(mode) && all.includes(environment)),
  'Use matrix|history|rules|revisit|sources <private-dir> or submit|observe|inspect|select <private-dir> dev|qa|prod.',
)
assert.ok(mode !== 'select' || ['qa', 'prod'].includes(environment), 'The Dev champion must be preserved.')
await mkdir(dir, { recursive: true, mode: 0o700 })
const load = async (name) => JSON.parse(await readFile(join(dir, name + '.json'), 'utf8'))
const save = async (name, value, initial = false) =>
  writeFile(join(dir, name + '.json'), JSON.stringify(value, null, 2) + '\n', {
    mode: 0o600,
    flag: initial ? 'wx' : 'w',
  })
const button = (node, name) => node.getByRole('button', { name, exact: true })
const link = (node, name) => node.getByRole('link', { name, exact: true })
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const prefix = (env) => 'gs://' + project + '-wb-' + (env === 'dev' ? '' : env + '-')
const sourceId = async (env) => (env === 'prod' ? (await load('qa')).id : devId)
const port = Number(process.env.WB_CHECK_PORT || 4395)
const { server, launch } = await connectDesktop(port)
const origin = loopback(port),
  api = origin + '/api/wb/'
server.listen(port, '127.0.0.1')
await once(server, 'listening')
let browser
const errors = []

function checkRoute(r, subject, env) {
  const { dataset: d, settings: s, pipeline: p, binding: b, template: t } = r
  assert.equal(r.catalog.project, 'foundation-main-42jk')
  assert.equal(r.catalog.dataset, 'lifecycle')
  assert.equal(r.profile.id, env)
  assert.equal(r.model.id, subject)
  assert.equal(d.sensitivity, 'synthetic')
  assert.equal(d.task, task[subject])
  assert.equal(d.id, subject + '--' + env)
  assert.equal(d.environment, env)
  assert.equal(d.dataProject, project)
  assert.ok(d.inputManifest.startsWith(prefix(env) + 'synthetic/approved/synthetic/' + env + '/'))
  assert.match(d.inputManifest, /#[0-9]{16,}$/)
  assert.equal(b.id, d.id)
  assert.equal(b.policy.requireCard, true)
  assert.deepEqual(b.policy.approvals, [])
  assert.equal(s.project, project)
  assert.equal(s.region, region)
  assert.equal(s.costCenter, 'synthetic')
  assert.equal(s.artifactProject, project)
  assert.deepEqual([s.cpu, s.memory, s.concurrency, s.timeoutSeconds], [2, 8, 2, 1800])
  assert.ok(s.budget >= 1 && s.budget <= 3)
  assert.deepEqual(t.resources, { cpu: s.cpu, memory: s.memory })
  for (const kind of ['runner', 'evaluator', 'submitter'])
    assert.equal(
      s[kind],
      'lifecycle-' +
        (env === 'dev' ? '' : 'test-') +
        env +
        '-' +
        kind +
        '@' +
        project +
        '.iam.gserviceaccount.com',
    )
  for (const root of [
    s.pipelineRoot,
    s.artifactRoot,
    s.configRoot,
    s.evaluationRoot,
    r.configUri,
    r.archiveUri,
    t.uri,
  ])
    assert.ok(root.startsWith(prefix(env) + 'artifacts/'), 'Storage outside the synthetic environment.')
  assert.equal(p.commit, expected)
  assert.equal(t.commit, expected)
  assert.equal(t.cache, false)
  assert.equal(p.adapter, 'healthpipe-v1')
  assert.equal(r.config.search.budget, s.budget)
  assert.equal(t.trainImage, p.trainImage)
  assert.equal(t.renderImage, p.renderImage)
  for (const ref of [t.trainImage, t.renderImage]) assert.match(ref, /@sha256:[0-9a-f]{64}$/)
  assert.deepEqual(
    r.split.roles.map((role) => role.name),
    ['train', 'tune', 'calibration', 'threshold', 'test'],
  )
  assert.equal(
    r.split.roles.reduce((n, role) => n + role.rows, 0),
    d.rows,
  )
  assert.equal(r.split.roles.at(-1).rows, r.basis.rows)
  return {
    model: subject,
    environment: env,
    pipeline: p.id,
    commit: p.commit,
    budget: s.budget,
    resources: t.resources,
    template: t.sha256,
    cache: t.cache,
    project: s.project,
    region: s.region,
    runner: s.runner,
    artifactRoot: s.artifactRoot,
    manifest: d.inputManifest,
    fingerprint: d.fingerprint,
    rows: d.rows,
    splitId: r.split.id,
    basisId: r.basis.id,
    rule: s.operatingRule,
  }
}

async function vertex(run) {
  const r = run.resolved
  const name = 'projects/' + project + '/locations/' + region + '/pipelineJobs/' + run.id
  assert.equal(r.job, name)
  const token = execFileSync('gcloud', ['auth', 'print-access-token'], {
    encoding: 'utf8',
    timeout: 30000,
  }).trim()
  const get = async (path) => {
    const res = await fetch('https://' + region + '-aiplatform.googleapis.com/v1/' + path, {
      headers: { authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(30000),
      redirect: 'error',
    })
    assert.equal(res.status, 200, 'Cannot inspect Vertex evidence')
    return res.json()
  }
  const job = await get(name)
  assert.equal(job.state, 'PIPELINE_STATE_SUCCEEDED')
  assert.equal(job.serviceAccount, r.settings.runner)
  assert.deepEqual(job.runtimeConfig.parameterValues, run.receipt.parameters)
  assert.equal(job.runtimeConfig.parameterValues.run_id, run.id)
  assert.equal(job.runtimeConfig.parameterValues.config_uri.split('#')[0], r.configUri)
  assert.match(job.runtimeConfig.parameterValues.config_uri, /#[0-9]{16,}$/)
  const steps = []
  const spec = job.pipelineSpec
  for (const [task, t] of Object.entries(spec.root.dag.tasks)) {
    assert.equal(t.cachingOptions?.enableCache ?? false, false)
    const detail = job.jobDetail.taskDetails.find((d) => d.taskName === task)
    assert.equal(detail?.state, 'SUCCEEDED')
    const custom = detail.executorDetail.containerDetail.mainJob
    assert.match(custom, /^projects\/[0-9]+\/locations\/us-central1\/customJobs\/[0-9]+$/)
    const executor =
      spec.deploymentSpec.executors[spec.components[t.componentRef.name].executorLabel].container
    const trainer = task === r.template.trainerTask
    assert.equal(executor.image, trainer ? r.pipeline.trainImage : r.pipeline.renderImage)
    if (trainer) {
      assert.equal(executor.resources.resourceCpuLimit, String(r.settings.cpu))
      assert.equal(executor.resources.resourceMemoryLimit, r.settings.memory + 'Gi')
    }
    const child = await get(custom)
    assert.equal(child.state, 'JOB_STATE_SUCCEEDED')
    assert.equal(child.jobSpec.serviceAccount, r.settings.runner)
    // Vertex sometimes reports the same rounded second for both timestamps
    // of a short renderer job. Check task timestamps and producer evidence.
    assert.ok(Date.parse(detail.endTime) > Date.parse(detail.startTime))
    assert.ok(Date.parse(child.endTime) >= Date.parse(child.startTime))
    if (run.steps)
      assert.ok(run.steps.some((s) => s.task === task && s.customJob === custom && s.state === 'SUCCEEDED'))
    steps.push({
      task,
      state: detail.state,
      custom,
      cache: false,
      start: detail.startTime,
      end: detail.endTime,
      limits: { cpu: executor.resources.resourceCpuLimit, memory: executor.resources.resourceMemoryLimit },
      image: executor.image,
    })
  }
  assert.equal(steps.length, 2)
  assert.ok(steps.some((s) => s.task === r.template.trainerTask))
  assert.ok(steps.some((s) => s.task === 'nbconvert'))
  const events = run.receipt.execution.map((e) => e.step)
  for (const e of ['load_validate', 'split', 'optuna_search', 'evaluate_test']) assert.ok(events.includes(e))
  if (run.receipt.task === 'binary')
    assert.ok(
      events.indexOf('choose_policy') > events.indexOf('optuna_search') &&
        events.indexOf('choose_policy') < events.indexOf('evaluate_test'),
    )
  return {
    job: name,
    state: job.state,
    config: job.runtimeConfig.parameterValues.config_uri,
    steps,
    execution: events,
  }
}

async function checkView(page, label, width = 1366, height = 768) {
  await page.setViewportSize({ width, height })
  await page.evaluate(async () => {
    await document.fonts.ready
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
  })
  const overflow = await page.evaluate(() => ({
    body: document.documentElement.scrollWidth - innerWidth,
    dialog: [...document.querySelectorAll('dialog[open]')].some(
      (n) => n.getBoundingClientRect().right > innerWidth + 1 || n.scrollWidth > n.clientWidth + 1,
    ),
  }))
  assert.ok(overflow.body <= 1 && !overflow.dialog, 'Overflow at ' + label + ' ' + width + 'px')
  await page.screenshot({ path: join(dir, label + '-' + width + '.png'), animations: 'disabled' })
}

async function download(container, label, kind) {
  const detail = container.locator('details.wb-json').filter({ hasText: label })
  if (!(await detail.evaluate((el) => el.open))) await detail.locator('summary').click()
  const file = container.page().waitForEvent('download')
  await button(detail, 'Download JSON').click()
  const download = await file
  const bytes = await readFile(await download.path())
  await download.delete()
  assert.ok(
    !/X-Goog-Signature|Bearer\s+\S+|BEGIN PRIVATE KEY|access_token=|GoogleAccessId=/i.test(
      bytes.toString('utf8'),
    ),
  )
  const result = JSON.parse(bytes)
  const parsed = contracts[kind].safeParse(result)
  if (!parsed.success) throw Error('Invalid ' + kind + ' at ' + parsed.error.issues[0].path.join('.'))
  return result
}

async function audit(page, run, { draft = false } = {}) {
  const { resolved: r, receipt, decision } = run
  const route = checkRoute(r, run.model, run.environment)
  assert.equal(run.execution, 'succeeded')
  assert.equal(run.ingestion, 'verified')
  assert.equal(run.jobState, 'PIPELINE_STATE_SUCCEEDED')
  assert.equal(receipt.parity, true)
  assert.equal(receipt.configSha256, r.configSha256)
  assert.deepEqual(receipt.config, r.config)
  assert.equal(receipt.split.id, r.split.id)
  assert.equal(receipt.basis.id, r.basis.id)
  assert.equal(receipt.trials.filter((t) => t.role === 'Optuna').length, r.settings.budget)
  assert.equal(receipt.selectedModel.id.length, 64)
  assert.equal(receipt.archiveUri, r.archiveUri)
  assert.ok(receipt.artifacts.length > 10)
  for (const a of receipt.artifacts) {
    assert.match(a.generation, /^[0-9]+$/)
    assert.match(a.sha256, /^[a-f0-9]{64}$/)
    assert.ok(a.uri.startsWith(r.archiveUri + '/'), 'Artifact outside target archive')
  }
  const live = await vertex(run)
  const runRoute = { model: run.model, environment: run.environment, id: run.id }
  const key = run.model + '-' + run.environment + '-' + run.id
  await page.goto(origin + '/' + href('run', runRoute))
  const task = receipt.task
  const binary = task === 'binary',
    regression = task === 'regression'
  const name = binary ? 'Compare thresholds' : regression ? 'Verify metrics' : 'Compare confidence cutoffs'
  await button(page, regression ? 'Metric verification' : 'Thresholds').click()
  const response = () =>
    page.waitForResponse((res) => res.url() === api + 'check-metrics', { timeout: 180000 })
  const first = response()
  await button(page, name).click()
  const result = await first
  if (!result.ok())
    throw Error(
      'Metric inspection failed ' +
        result.status() +
        ' for ' +
        run.id +
        ' · ' +
        String((await result.json()).error).slice(0, 160),
    )
  const checked = await result.json()
  assert.equal(checked.modelVersion, receipt.selectedModel.id)
  assert.equal(checked.testRows, receipt.basis.rows)
  assert.equal(checked.selectionRows, r.split.roles.find((x) => x.name === 'threshold').rows)
  assert.deepEqual(checked.finalMetrics.test, receipt.metrics)
  assert.deepEqual(checked.finalMetrics.baseline, receipt.internal)
  assert.deepEqual(checked.finalMetrics.dummy, receipt.dummy)
  assert.deepEqual(
    Object.entries(checked.finalMetrics.definitions)
      .filter(([, v]) => !v)
      .map(([k]) => k),
    [],
  )
  assert.ok(checked.checks.boundsReplayed && checked.checks.intervals > 0)
  assert.equal(checked.options.length, binary ? 14 : regression ? 0 : 7)
  assert.equal(checked.options.filter((o) => o.selected).length, regression ? 0 : 1)
  if (!regression)
    assert.equal(
      checked.options.find((o) => o.selected).cutoff,
      receipt.metrics[binary ? 'threshold' : 'min_confidence'],
    )
  if (receipt.runtime.metricChecks) assert.deepEqual(checked.checks, receipt.runtime.metricChecks)
  const modal = page.getByRole('dialog', { name, exact: true })
  await modal.getByText(/Metric checks passed/).waitFor()
  assert.ok(page.url().includes('filter=thresholds'))
  await checkView(page, key)
  if (draft || run.id === devId) {
    await checkView(page, key, 390, 844)
    await checkView(page, key, 1440, 960)
  }
  if (draft) {
    await modal.getByLabel('Try a threshold').fill('0.375')
    const custom = response()
    await button(modal, 'Calculate').click()
    const reply = await custom
    assert.equal(reply.status(), 200)
    const preview = await reply.json()
    assert.deepEqual(checked.finalMetrics, preview.finalMetrics)
    const selection = preview.options.find((o) => o.name === 'preview')
    assert.equal(selection.cutoff, 0.375)
    assert.equal(selection.metrics.sample_count, checked.selectionRows)
    await modal.locator('input[type="radio"]:checked').locator('..').getByText('Custom cutoff').waitFor()
    await checkView(page, 'threshold-draft')
    await link(modal, 'Use rule in new run').click()
    await page.getByRole('spinbutton', { name: 'Positive threshold', exact: true }).waitFor()
    assert.equal(
      await page.getByRole('spinbutton', { name: 'Positive threshold', exact: true }).inputValue(),
      '0.375',
    )
    assert.equal(
      await page.getByRole('combobox', { name: 'Operating rule', exact: true }).inputValue(),
      'fixed',
    )
    return
  }
  const exported = await download(modal, 'Verified metrics and development results', 'metric-check')
  assert.deepEqual(exported.value, checked)
  await button(modal, 'Close dialog').click()
  await modal.waitFor({ state: 'hidden' })
  assert.ok(!page.url().includes('filter=thresholds'))
  // Verify the authorized download byte-for-byte without persisting report HTML.
  assert.equal(run.card, 'verified')
  const card = receipt.artifacts.findIndex((a) => a.uri === receipt.card.uri)
  assert.notEqual(card, -1)
  const downloaded = await page.request.get(api + 'artifact/' + run.id + '/' + card + '?download=1')
  assert.equal(downloaded.status(), 200)
  assert.equal(hash(await downloaded.body()), receipt.card.sha256)
  assert.equal(decision.comparisons[0].candidate, receipt.metrics[decision.policy.metric])
  const summary = {
    ...route,
    ...live,
    id: run.id,
    operation: run.operationId,
    modelVersion: receipt.selectedModel.id,
    source: run.request.sourceRunId,
    configurationHash: r.hash,
    decisionHash: decision.hash,
    card: { uri: receipt.card.uri, generation: receipt.card.generation, sha256: receipt.card.sha256 },
    artifacts: receipt.artifacts.length,
    estimator: receipt.runtime.estimator.sha256,
    selectionRows: checked.selectionRows,
    testRows: checked.testRows,
    checks: checked.checks,
    metric: decision.policy.metric,
    score: receipt.metrics[decision.policy.metric],
    cutoff: receipt.metrics.threshold ?? receipt.metrics.min_confidence,
    comparisons: decision.comparisons.map(({ kind, baseline, baselineId, improvement, outcome }) => ({
      kind,
      baseline,
      baselineId,
      improvement,
      outcome,
    })),
    eligible: decision.eligible,
    report: checked.revision,
  }
  console.log('Verified', run.id, summary.metric, summary.score, summary.cutoff, summary.checks)
  return summary
}

async function review(page, stage, originRun, routeName) {
  const promote = stage !== 'dev'
  const r = originRun.resolved
  const before = checkRoute(r, model, originRun.environment)
  assert.equal(originRun.accepted?.revision, 1)
  assert.ok(originRun.handoff)
  assert.ok(originRun.decision?.eligible)
  if (promote) {
    await page.goto(origin + '/' + href('promotions', { model, environment: originRun.environment }))
    await button(page, 'Compare environments').click()
    const modal = page.getByRole('dialog')
    assert.equal(await modal.getByRole('row').count(), 4)
    assert.equal(await modal.getByText('Matching limits', { exact: true }).count(), 2)
    await checkView(page, 'compare-' + stage)
    await checkView(page, 'compare-' + stage, 390, 844)
    await page.setViewportSize({ width: 1366, height: 768 })
    await button(modal, 'Close dialog').click()
    await link(page, 'Retrain in ' + routeName)
      .first()
      .click()
    assert.ok(new URLSearchParams(page.url().split('?')[1]).get('source') === originRun.id)
  } else await audit(page, originRun, { draft: true })
  const response = page.waitForResponse((res) => res.url() === api + 'preflight', { timeout: 190000 })
  await button(page, 'Review training').click()
  const resp = await response
  assert.equal(resp.status(), 200)
  const data = await resp.json()
  if (!data.ready)
    throw Error(
      'Preflight failed: ' + JSON.stringify(data.checks?.filter((c) => c.status === 'failed')).slice(0, 220),
    )
  await page.getByText('Ready for submission', { exact: true }).waitFor()
  const target = data.resolved
  const result = checkRoute(target, model, stage)
  assert.equal(result.budget, 3)
  assert.equal(result.template, before.template)
  assert.equal(
    target.archiveUri,
    target.settings.artifactRoot + '/' + model + '/' + stage + '/runs/' + data.runId,
  )
  if (promote) {
    assert.equal(data.request.sourceRunId, originRun.id)
    assert.equal(target.sourceLineage.at(-1).modelVersion, originRun.receipt.selectedModel.id)
    assert.equal(target.sourceLineage.length, stage === 'prod' ? 2 : 1)
    assert.deepEqual(target.config.thresholds, r.config.thresholds)
    assert.deepEqual(target.settings.operatingRule, { deployment: 'best_f2' })
    assert.equal(target.origins.operatingRule, 'source recipe')
    for (const field of ['manifest', 'fingerprint', 'runner', 'splitId', 'basisId', 'artifactRoot'])
      assert.notEqual(result[field], before[field], field + ' must belong to the destination.')
    assert.ok(!JSON.stringify(target.config).includes(prefix(originRun.environment) + 'synthetic/'))
    assert.ok(!JSON.stringify(target.config).includes(prefix(originRun.environment) + 'artifacts/'))
  } else {
    assert.deepEqual(target.settings.operatingRule, { deployment: 'fixed', fixed: 0.375 })
    assert.equal(target.config.thresholds.fixed, 0.375)
    assert.equal(target.config.thresholds.deployment, 'fixed')
    assert.equal(result.splitId, before.splitId)
    assert.equal(result.basisId, before.basisId)
    assert.equal(result.fingerprint, before.fingerprint)
  }
  await checkView(page, 'review-' + stage)
  const pin = {
    ...result,
    id: data.runId,
    job: target.job,
    source: data.request.sourceRunId,
    configurationHash: target.hash,
  }
  await save(stage, pin, true)
  const done = page.waitForResponse((res) => res.url() === api + 'command', { timeout: 90000 })
  await button(page, promote ? 'Retrain in ' + routeName : 'Start training').click()
  const accepted = await done
  assert.equal(accepted.status(), 200, 'Reconcile the saved operation before attempting another submission.')
  const run = await accepted.json()
  assert.equal(run.id, data.runId)
  assert.equal(run.resolved.hash, pin.configurationHash)
  assert.equal(run.resolved.job, pin.job)
  assert.equal(run.request.sourceRunId, pin.source)
  await page.waitForURL((u) => u.hash.includes('id=' + pin.id))
  await page.getByRole('heading', { name: 'Confirmed timeline' }).waitFor()
  console.log('Accepted', stage, run.id, run.operationId, run.execution)
}

async function accept(page, run, inspected) {
  assert.notEqual(run.environment, 'dev')
  assert.equal(run.model, model)
  assert.equal(run.decision.incumbentRevision, 0)
  assert.equal(run.decision.comparisons[0].outcome, 'no baseline')
  assert.equal(run.decision.eligible, true)
  assert.equal(run.approvals.length, 0)
  assert.equal(inspected.id, run.id)
  assert.equal(inspected.modelVersion, run.receipt.selectedModel.id)
  assert.equal(inspected.decisionHash, run.decision.hash)
  assert.equal(inspected.configurationHash, run.resolved.hash)
  assert.equal(inspected.card.sha256, run.receipt.card.sha256)
  checkRoute(run.resolved, model, run.environment)
  await page.goto(origin + '/' + href('run', { model, environment: run.environment, id: run.id }))
  const dialog = page.getByRole('dialog')
  const issue = async (label, action) => {
    await button(page, label).click()
    await dialog.getByText(run.resolved.model.name, { exact: true }).waitFor()
    const response = page.waitForResponse((res) => res.url() === api + 'command')
    await button(dialog, action).click()
    const ack = await response
    assert.equal(ack.status(), 200)
    const saved = await ack.json()
    assert.equal(saved.id, run.id)
    assert.equal(saved.accepted.revision, 1)
    assert.equal(saved.receipt.selectedModel.id, inspected.modelVersion)
    await dialog.waitFor({ state: 'hidden' })
  }
  if (!run.accepted) await issue('Accept champion', 'Confirm selection')
  if (!run.handoff) await issue('Create handoff', 'Issue handoff')
  await page.reload()
  const panel = page.locator('.wb-handoff')
  await panel.waitFor()
  const handoff = await download(panel, 'Immutable handoff', 'handoff')
  assert.equal(handoff.model, model)
  assert.equal(handoff.runId, run.id)
  assert.equal(handoff.environment, run.environment)
  assert.equal(handoff.configuration.hash, run.resolved.hash)
  assert.equal(handoff.champion.revision, 1)
  assert.equal(handoff.card.sha256, inspected.card.sha256)
  assert.equal(handoff.receipt.selectedModel.id, inspected.modelVersion)
  assert.equal(handoff.decision.hash, inspected.decisionHash)
  assert.deepEqual(handoff.receipt.runtime.policy, run.receipt.runtime.policy)
  assert.deepEqual(handoff.receipt.metrics, run.receipt.metrics)
  assert.deepEqual(handoff.lineage, run.request)
  assert.deepEqual(handoff.configuration.sourceLineage, run.resolved.sourceLineage)
  assert.deepEqual(handoff.approvals, [])
  await button(page, 'Verify handoff').click()
  await button(dialog, 'Check issuance').click()
  await dialog.getByText(/Verified issuance\./).waitFor()
  await dialog.locator('textarea').fill(JSON.stringify({ ...handoff, environment: 'dev' }))
  await button(dialog, 'Check issuance').click()
  await dialog.getByText(/Verification failed/).waitFor()
  await save(environment + '-issuance', {
    id: run.id,
    digest: handoff.digest,
    revision: 1,
    verified: true,
    tamperRejected: true,
    lineage: handoff.configuration.sourceLineage.map((row) => row.runId),
    approvalGates: [],
  })
  console.log('Champion revision 1 and handoff verified', run.id, handoff.digest)
}

async function matrix(page) {
  const results = []
  for (const env of all)
    for (const subject of models) {
      const overrides =
        subject === 'state' && env === 'qa' ? { operatingRule: { min_confidence: 0.67 } } : undefined
      const res = await page.request.post(api + 'preflight', {
        headers: { origin },
        data: { model: subject, environment: env, overrides },
        timeout: 190000,
      })
      assert.equal(res.status(), 200)
      const review = await res.json()
      if (!review.ready)
        throw Error(
          'Preflight failed: ' +
            JSON.stringify(review.checks.filter((c) => c.status === 'failed')).slice(0, 250),
        )
      const result = checkRoute(review.resolved, subject, env)
      if (overrides) assert.equal(review.resolved.config.thresholds.min_confidence, 0.67)
      results.push({ ...result, checks: review.checks.map(({ name, status }) => ({ name, status })) })
      console.log('Checked', subject, env, result.rows, result.budget, result.template.slice(0, 12))
      await save('preflights', results)
    }
  for (const subject of models) {
    const entries = results.filter((v) => v.model === subject)
    for (const field of ['runner', 'artifactRoot', 'manifest', 'fingerprint', 'basisId', 'splitId'])
      assert.equal(new Set(entries.map((v) => v[field])).size, 3, field + ' must be distinct for ' + subject)
    assert.equal(new Set(entries.map((v) => v.template)).size, 1)
    assert.ok(entries.every((v) => v.budget === 3))
  }
}

// Follow the same links a reviewer uses. Only request approved metadata.
async function sources(page, state) {
  const { preflights } = JSON.parse(
    await readFile(new URL('../docs/workbench/evidence/ready-managed.json', import.meta.url), 'utf8'),
  )
  const nav = page.getByRole('navigation', { name: 'Workbench' })
  const results = []
  for (const subject of models) {
    const start = { model: subject, environment: 'dev' }
    await page.goto(origin + '/' + href('overview', start))
    await link(nav, 'Source Data').click()
    for (const env of all) {
      const scope = { model: subject, environment: env }
      if (env !== 'dev') await page.locator('.wb-top .wb-environment select').selectOption(env)
      await page.waitForURL((url) => url.hash === href('source', scope))
      const d = state.datasets.find((d) => d.model === subject && d.environment === env)
      const pin = preflights.find((p) => p.model === subject && p.environment === env)
      assert.equal(d.sensitivity, 'synthetic')
      assert.equal(d.inputManifest, pin.manifest)
      assert.equal(d.fingerprint, pin.fingerprint)
      const inspect = link(page, 'Inspect source')
      await inspect.waitFor()
      assert.equal(await inspect.getAttribute('href'), href('source', { ...scope, id: d.id }))
      assert.equal(await link(page, 'Monthly feeds').count(), env === 'dev' ? 1 : 0)
      const next = page.waitForResponse((r) => r.url() === api + 'source', { timeout: 120000 })
      await inspect.click()
      const response = await next
      const query = { ...scope, id: d.id, revision: d.revision }
      assert.equal(response.status(), 200)
      assert.deepEqual(response.request().postDataJSON(), query)
      const meta = contracts['source-manifest'].shape.value.shape.manifest.parse(await response.json())
      assert.ok(meta.schema[d.target])
      for (const uri of [meta.table, meta.assignment, ...meta.shards.map((s) => s.uri)]) {
        assert.ok(uri.startsWith(prefix(env) + 'synthetic/approved/synthetic/' + env + '/'))
        assert.match(uri, /#\d+$/)
      }
      await page.getByText('Manifests verified').waitFor()
      assert.equal(await page.locator('.wb-dictionary tbody tr').count(), Object.keys(meta.schema).length)
      const foreign = await page.request.post(api + 'source', {
        headers: { origin },
        data: { ...query, environment: env === 'dev' ? 'qa' : 'dev' },
      })
      assert.equal(foreign.status(), 404)
      await link(nav, 'Pipeline connections').click()
      await page.waitForURL((url) => url.hash === href('pipelines', scope))
      await link(nav, 'Source Data').click()
      await page.waitForURL((url) => url.hash === href('source', scope))
      results.push({
        ...query,
        manifest: pin.manifest,
        fingerprint: pin.fingerprint,
        tableSha256: meta.tableSha256,
        assignmentSha256: meta.assignmentSha256,
        orderedShards: hash(JSON.stringify(meta.shards)),
        files: meta.shards.length,
        columns: Object.keys(meta.schema).length,
        foreignStatus: foreign.status(),
      })
      console.log('Verified scoped source, schema and registered files', subject, env, meta.shards.length)
    }
  }
  return save('sources', { schemaVersion: 1, results })
}

// After a new release, re-open the three issued versions and a rejected
// challenger. This path never sends a command, even if review state has changed.
async function revisit(page, state) {
  const { runs: pins, issuance } = JSON.parse(
    await readFile(new URL('../docs/workbench/evidence/ready-managed.json', import.meta.url), 'utf8'),
  )
  const results = []
  const comparison = pins.find((r) => r.rule?.deployment === 'fixed')
  const chain = [devId, ...issuance.map((r) => r.id)]
  for (const [n, id] of [...chain, comparison.id].entries()) {
    const pin = pins.find((r) => r.id === id)
    const run = state.runs.find((r) => r.id === id)
    const { environment: stage, receipt } = run
    const scope = { model, environment: stage }
    checkRoute(run.resolved, model, stage)
    assert.equal(pin.decisionHash, run.decision.hash)
    assert.equal(pin.modelVersion, receipt.selectedModel.id)
    assert.equal(pin.score, receipt.metrics[pin.metric])
    assert.equal(pin.cutoff, receipt.metrics.threshold)
    const { sample_count, alert_count, tp, fp, tn, fn, precision, recall } = receipt.metrics
    assert.equal(tp + fp + tn + fn, sample_count)
    assert.equal(tp + fp, alert_count)
    assert.ok(Math.abs(tp / alert_count - precision) < 1e-14 && Math.abs(tp / (tp + fn) - recall) < 1e-14)
    results.push({
      id,
      stage,
      cutoff: pin.cutoff,
      sample_count,
      alert_count,
      tp,
      fp,
      tn,
      fn,
      precision,
      recall,
    })
    if (n === 3) {
      assert.equal(run.evaluation, 'ineligible')
      assert.ok(!run.accepted && !run.handoff)
      await page.goto(origin + '/' + href('run', { ...scope, id }))
      const panel = page.locator('.wb-frozen')
      await panel.locator('summary').click()
      const champion = state.runs.find((r) => r.id === chain[0])
      const prior = state.runs.find(
        (r) => r.id === run.decision.comparisons.find((c) => c.kind === 'previous').baselineId,
      )
      assert.ok(champion.id !== prior.id)
      for (const [i, key] of ['threshold', 'alert_count', 'fp', 'fn', 'precision', 'recall'].entries()) {
        const values = await panel
          .locator('tbody tr')
          .nth(i)
          .locator('td bdi')
          .evaluateAll((nodes) => nodes.map((el) => Number(el.title)))
        assert.deepEqual(
          values,
          [champion, prior, run].map((r) => r.receipt.metrics[key]),
        )
      }
      for (const [width, height] of [
        [1366, 768],
        [1024, 768],
        [390, 844],
        [320, 760],
      ]) {
        await page.setViewportSize({ width, height })
        await panel.evaluate((n) => n.scrollIntoView({ block: 'center' }))
        assert.ok(await panel.locator('.wb-table').evaluate((n) => n.scrollWidth <= n.clientWidth + 1))
        await checkView(page, 'frozen', width, height)
      }
      break
    }
    assert.equal(state.champions.find((c) => c.model === model && c.environment === stage)?.runId, id)
    const digest = n === 0 ? recorded.handoff.digest : issuance[n - 1].digest
    assert.equal(run.handoff.digest, digest)
    await page.goto(origin + '/' + href('run', { ...scope, id }))
    const panel = page.locator('.wb-handoff')
    await panel.waitFor()
    const handoff = await download(panel, 'Immutable handoff', 'handoff')
    assert.equal(handoff.digest, digest)
    assert.equal(handoff.receipt.metrics.threshold, pin.cutoff)
    assert.equal(handoff.receipt.selectedModel.id, pin.modelVersion)
    assert.deepEqual(
      (handoff.configuration.sourceLineage || []).map((s) => s.runId),
      chain.slice(0, n),
    )
    const dialog = page.getByRole('dialog')
    await button(page, 'Verify handoff').click()
    await button(dialog, 'Check issuance').click()
    await dialog.getByText(/Verified issuance\./).waitFor()
    await button(dialog, 'Close dialog').click()
    if (n === 2) continue
    const next = state.runs.find((r) => r.id === chain[n + 1])
    const label = next.resolved.profile.name
    await page.goto(origin + '/' + href('overview', scope))
    await link(page, label + ' · Handoff created').click()
    await page.waitForURL((url) => url.hash.includes(next.id))
    await page.goBack()
    await link(page, 'Retrain in ' + label).click()
    await page.getByText(/This source already has a request/).waitFor()
    const response = page.waitForResponse((r) => r.url() === api + 'preflight', { timeout: 180000 })
    await button(page, 'Review training').click()
    const review = await (await response).json()
    assert.ok(review.ready)
    assert.notEqual(review.runId, next.id)
    assert.equal(review.request.sourceRunId, id)
    assert.equal(review.resolved.dataset.fingerprint, next.resolved.dataset.fingerprint)
    assert.equal(review.resolved.template.sha256, next.resolved.template.sha256)
    assert.deepEqual(review.resolved.config.thresholds, next.resolved.config.thresholds)
    await page.getByText(/This source already has a request/).waitFor()
    await button(page, 'Retrain in ' + label).waitFor()
  }
  await save('revisit', { results, issued: chain, repeatPreflights: 2, commands: 0 })
  console.log(
    'Verified three historical handoffs, two linked destination reviews and all frozen comparison cells.',
  )
}

async function operate(page, state) {
  assert.equal(state.mode, 'cloud')
  assert.equal(state.catalog.project, 'foundation-main-42jk')
  assert.equal(state.sync.quarantined, 0)
  assert.equal(state.champions.find((c) => c.model === model && c.environment === 'dev')?.runId, devId)
  if (mode === 'matrix') return matrix(page)
  if (mode === 'sources') return sources(page, state)
  if (mode === 'revisit') return revisit(page, state)
  if (mode === 'rules') {
    const examples = ['admission', 'state'].map((subject) =>
      state.runs.find(
        (run) =>
          recorded.runs.some((pin) => pin.id === run.id) &&
          run.model === subject &&
          (subject !== model || run.id === devId),
      ),
    )
    for (const run of examples) checkRoute(run.resolved, run.model, 'dev')
    return save('rules', await verifyRules(page, examples, { api, origin, checkView, download, save }))
  }
  if (mode === 'history') {
    const checks = []
    for (const record of recorded.runs) {
      const run = state.runs.find((row) => row.id === record.id)
      assert.equal(run.resolved.hash, record.configurationHash)
      assert.equal(run.receipt.selectedModel.id, record.modelVersion)
      if (run.id === devId) assert.equal(run.handoff.digest, recorded.handoff.digest)
      checks.push(await audit(page, run))
      await save('history', checks)
    }
    return
  }
  const scoped = state.runs.filter((r) => r.model === model && r.environment === environment)
  const profile = state.profiles.find((p) => p.id === environment)
  const source = await sourceId(environment)
  const prior = state.runs.find((r) => r.id === source)
  assert.ok(prior?.accepted)
  if (mode === 'submit') {
    // Never repeat a managed fit, even after loss of the local command receipt.
    const existing = scoped
      .filter((r) => environment !== 'dev' || !recorded.runs.some((pin) => pin.id === r.id))
      .filter((r) => r.execution !== 'failed' && r.execution !== 'cancelled')
    assert.equal(existing.length, 0, 'A prior request already exists. Reconcile that run.')
    const jobs = state.runs.filter(
      (r) =>
        ['running', 'cancel requested', 'queued'].includes(r.execution) &&
        r.resolved.settings.project === project &&
        r.resolved.settings.region === region,
    )
    assert.ok(jobs.length < 2, 'Shared capacity reached. Wait for an existing job.')
    return review(page, environment, prior, profile.name)
  }
  const pin = await load(environment)
  assert.equal(pin.environment, environment)
  let run = scoped.find((row) => row.id === pin.id)
  assert.ok(run, 'Could not find the submitted operation. Inspect its saved ID before taking any action.')
  if (mode === 'observe') {
    let last = ''
    const deadline = Date.now() + 2100000
    while (true) {
      const current = [
        run.execution,
        run.jobState,
        run.ingestion,
        run.evaluation,
        run.card,
        ...(run.steps || []).map((s) => s.role + '=' + s.state),
      ].join(' · ')
      if (last !== current) console.log(run.id, current)
      last = current
      assert.ok(
        !['failed', 'cancelled', 'rejected'].includes(run.execution) &&
          run.ingestion !== 'failed' &&
          run.evaluation !== 'blocked',
        'Run requires reconciliation. Open its timeline before any retry.',
      )
      if (
        run.execution === 'succeeded' &&
        run.ingestion === 'verified' &&
        ['eligible', 'ineligible'].includes(run.evaluation)
      )
        break
      assert.ok(Date.now() < deadline, 'Reached observation limit. Reconcile the same ID.')
      await delay(15000)
      const response = await page.request.get(api + 'state')
      assert.equal(response.status(), 200)
      run = (await response.json()).runs.find((r) => r.id === pin.id)
    }
  }
  assert.equal(run.resolved.hash, pin.configurationHash)
  assert.equal(run.resolved.job, pin.job)
  assert.equal(run.request.sourceRunId, pin.source)
  assert.notEqual(run.operationId, prior.operationId)
  assert.notEqual(run.id, prior.id)
  assert.notEqual(run.receipt.selectedModel.id, prior.receipt.selectedModel.id)
  assert.ok(run.steps.length === 2 && run.steps.every((s) => s.state === 'SUCCEEDED'))
  if (environment === 'dev') {
    assert.equal(run.receipt.metrics.threshold, 0.375)
    assert.equal(run.receipt.runtime.policy.name, 'fixed')
    assert.equal(run.decision.comparisons[0].baselineId, prior.id)
    assert.equal(run.decision.comparisons[0].outcome, 'tied')
    assert.equal(run.decision.eligible, false)
  } else {
    assert.equal(run.request.sourceRunId, prior.id)
    assert.equal(run.receipt.runtime.policy.name, 'best_f2')
    assert.equal(run.receipt.runtime.policy.selection_split, 'threshold')
    assert.notEqual(run.receipt.basis.id, prior.receipt.basis.id)
    assert.notEqual(run.receipt.split.id, prior.receipt.split.id)
    assert.notEqual(run.receipt.metrics.threshold, prior.receipt.metrics.threshold)
    assert.ok(run.decision.comparisons[0].baseline == null && run.decision.comparisons[0].candidate != null)
  }
  if (mode === 'select') return accept(page, run, await load(environment + '-verified'))
  if (mode === 'inspect') await save(environment + '-verified', await audit(page, run))
}

try {
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const page = await context.newPage()
  page.setDefaultTimeout(30000)
  page.on('pageerror', (e) => errors.push(e.name))
  await page.route('**/api/wb/**', (route) => {
    const req = route.request()
    if (req.method() === 'GET') return route.continue()
    const name = req.url().slice(api.length).split('?')[0]
    if (mode === 'sources' && name === 'source') return route.continue()
    if (['check-metrics', 'export', 'verify'].includes(name)) return route.continue()
    if (name === 'preflight' && ['matrix', 'submit', 'rules', 'revisit'].includes(mode))
      return route.continue()
    if (name === 'command') {
      const cmd = req.postDataJSON()
      if (
        (mode === 'submit' && cmd.action === 'launch') ||
        (mode === 'select' && ['accept', 'handoff'].includes(cmd.action))
      )
        return route.continue()
    }
    errors.push('Unexpected browser operation')
    return route.abort()
  })
  const initial = page.waitForResponse((res) => res.url() === api + 'state')
  await page.goto(launch)
  const state = await (await initial).json()
  await operate(page, state)
  assert.deepEqual(errors, [])
} finally {
  await browser?.close()
  server.close()
  server.closeAllConnections()
}
