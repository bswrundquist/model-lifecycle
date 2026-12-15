// Verify the preserved aggregate evidence without contacting cloud services.
// Use qualify-environments and check-managed-catalog for provider checks.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import Ajv from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { digest, safeData } from '../server/workbench/core.ts'
import { contracts } from '../server/workbench/schemas.ts'

async function evidence(name) {
  const text = await readFile(
    new URL('../docs/workbench/evidence/' + name + '.json', import.meta.url),
    'utf8',
  )
  const value = JSON.parse(text)
  safeData(value)
  assert.doesNotMatch(
    text,
    /accounts\.google\.com:\d+|@gmail\.|wb_session|#connect=|"(patient_id|encounter_id|predictions|row_id)"\s*:/i,
  )
  return value
}
function unique(items) {
  assert.ok(!items.includes(undefined))
  assert.equal(new Set(items).size, items.length)
}
const sha = /^[0-9a-f]{64}$/
const stages = ['dev', 'qa', 'prod']
const project = 'ml-lifecycle-dev'
const pin = '76f37e5fb6725a35c55026b2843d281ff7ea704d'
const { services, runners } = await evidence('ready-access')
for (const service of ['api', 'worker']) {
  const s = services[service]
  assert.equal(s.failed, 0)
  assert.equal(s.checks.length, 44)
  assert.equal(s.checks.filter((c) => c.check.includes(' / deny ')).length, 12)
  assert.ok(s.checks.every((c) => c.status === 'verified'))
}
assert.deepEqual(
  runners.map((r) => r.route),
  stages,
)
for (const r of runners) {
  assert.equal(r.state, 'JOB_STATE_SUCCEEDED')
  assert.equal(r.allowedBuckets, 2)
  assert.equal(r.allowedPins, r.route === 'dev' ? 4 : 3)
  assert.equal(r.deniedBuckets, 4)
  assert.equal(r.deniedPins, r.route === 'dev' ? 6 : 7)
}
const previous = await evidence('quality-gcp')
const { runs, preflights, catalog, issuance } = await evidence('ready-managed')
const { results: sources } = await evidence('ready-sources')
assert.equal(sources.length, 9)
unique(sources.map((s) => s.id))
const get = (id) => runs.find((r) => r.id === id)
assert.equal(preflights.length, 9)
for (const model of ['admission', 'state', 'utilization']) {
  const routes = preflights.filter((r) => r.model === model)
  const publications = sources.filter((s) => s.model === model)
  for (const field of ['tableSha256', 'assignmentSha256', 'orderedShards']) {
    unique(publications.map((s) => s[field]))
    for (const s of publications) assert.match(s[field], sha)
  }
  assert.deepEqual(routes.map((r) => r.environment).sort(), stages.slice().sort())
  for (const key of ['runner', 'manifest', 'fingerprint', 'splitId', 'basisId', 'artifactRoot'])
    unique(routes.map((r) => r[key]))
  for (const r of routes) {
    const source = publications.find((s) => s.environment === r.environment)
    assert.equal(source.id, model + '--' + r.environment)
    assert.equal(source.revision, 1)
    assert.equal(source.manifest, r.manifest)
    assert.equal(source.fingerprint, r.fingerprint)
    assert.deepEqual([source.columns, source.files, source.foreignStatus], [14, 2, 404])
    assert.equal(r.template, routes[0].template)
    assert.equal(r.commit, pin)
    assert.equal(r.project, project)
    assert.equal(r.region, 'us-central1')
    assert.equal(r.budget, 3)
    assert.equal(r.cache, false)
    assert.deepEqual(r.resources, { cpu: 2, memory: 8 })
    assert.equal(r.runner, runners.find((x) => x.route === r.environment).account)
    const root = 'gs://' + project + '-wb-' + (r.environment === 'dev' ? '' : r.environment + '-')
    assert.equal(r.artifactRoot, root + 'artifacts/archives')
    assert.ok(r.manifest.startsWith(root + 'synthetic/approved/synthetic/' + r.environment + '/'))
    assert.match(r.manifest, /#\d{16,}$/)
    assert.deepEqual(
      r.checks.filter((c) => c.status !== 'verified'),
      [{ name: 'Runtime permissions', status: 'not checked' }],
    )
  }
}
assert.equal(runs.length, 7)
for (const field of ['id', 'operation', 'modelVersion', 'job', 'config', 'configurationHash'])
  unique(runs.map((r) => r[field]))
unique(runs.flatMap((r) => r.steps.map((step) => step.custom)))
for (const r of runs) {
  const route = preflights.find((p) => p.environment === r.environment && p.model === r.model)
  for (const k of [
    'pipeline',
    'commit',
    'template',
    'project',
    'region',
    'runner',
    'artifactRoot',
    'manifest',
    'rows',
    'fingerprint',
    'splitId',
    'basisId',
  ])
    assert.equal(r[k], route[k])
  assert.ok(r.state === 'PIPELINE_STATE_SUCCEEDED' && !r.cache)
  assert.equal(r.steps.length, 2)
  assert.equal(
    r.card.uri,
    r.artifactRoot + '/' + r.model + '/' + r.environment + '/runs/' + r.id + '/model_card.html',
  )
  assert.match(r.card.generation, /^[0-9]+$/)
  assert.match(r.card.sha256, sha)
  for (const s of r.steps) {
    assert.equal(s.state, 'SUCCEEDED')
    assert.equal(s.cache, false)
    assert.ok(Date.parse(s.start) < Date.parse(s.end))
    assert.match(s.image, /@sha256:[0-9a-f]{64}$/)
    assert.deepEqual(
      s.limits,
      s.task === 'nbconvert' ? { cpu: '1', memory: '2Gi' } : { cpu: '2', memory: '8Gi' },
    )
  }
  assert.ok(r.execution.includes('optuna_search') && r.execution.includes('verify_bundle'))
  if (r.model === 'admission')
    assert.ok(
      r.execution.indexOf('choose_policy') > 0 &&
        r.execution.indexOf('choose_policy') < r.execution.indexOf('evaluate_test'),
    )
  const n = { admission: 29, state: 21, utilization: 12 }[r.model]
  assert.deepEqual([r.checks.test, r.checks.baseline, r.checks.dummy], [n, n, n])
  assert.ok(r.checks.boundsReplayed && r.checks.resamples === 100)
  const record = catalog.runs.find((v) => v.id === r.id)
  assert.equal(record.observations, 3 * n)
  assert.equal(record.artifacts, r.artifacts)
  assert.equal(record.decision, r.decisionHash)
  assert.ok(record.runRevision > 0)
}
assert.equal(catalog.catalog, 'foundation-main-42jk.lifecycle')
assert.equal(
  catalog.runs.reduce((s, r) => s + r.nulls, 0),
  13,
)
assert.equal(
  runs.reduce((s, r) => s + r.checks.intervals, 0),
  89,
)
const expected = {
  runs: 7,
  attempts: 7,
  promotions: 2,
  versions: 7,
  bases: 7,
  splits: 35,
  metrics: 534,
  comparisons: 7,
  baselines: 28,
  champions: 3,
  handoffs: 3,
  approvals: 0,
  artifacts: 626,
}
const replay = await evidence('ready-catalog-replay')
assert.equal(replay.catalog, catalog.catalog)
assert.equal(replay.location, catalog.location)
assert.ok(Date.parse(replay.checkedAt) > Date.parse(catalog.checkedAt))
assert.deepEqual(replay.runs, catalog.runs)
unique([catalog, replay].flatMap((c) => Object.values(c.views).map((v) => v.job)))
for (const [name, n] of Object.entries(expected)) {
  for (const v of [catalog.views[name], replay.views[name]]) {
    assert.equal(v.rows, n)
    assert.ok(v.job && v.dryRunBytes <= 268435456)
  }
}
for (const before of previous.runs) {
  const run = get(before.id)
  for (const key of ['score', 'configurationHash', 'modelVersion']) assert.equal(run[key], before[key])
  assert.deepEqual(run.card.sha256, before.card.sha256)
}
const chain = [previous.history.id, ...issuance.map((h) => h.id)]
assert.deepEqual(
  chain.map((id) => get(id).environment),
  stages,
)
for (const [i, h] of issuance.entries()) {
  assert.match(h.digest, sha)
  assert.ok(h.verified && h.tamperRejected && h.revision === 1 && !h.approvalGates.length)
  assert.deepEqual(h.lineage, chain.slice(0, i + 1))
  const r = get(h.id)
  assert.equal(r.source, chain[i])
  assert.equal(r.rule.deployment, 'best_f2')
  assert.equal(r.comparisons[0].outcome, 'no baseline')
  assert.equal(r.eligible, true)
}
const fixed = runs.find((r) => r.rule?.deployment === 'fixed')
assert.equal(fixed.cutoff, 0.375)
assert.equal(fixed.eligible, false)
assert.equal(fixed.basisId, get(chain[0]).basisId)
assert.equal(fixed.score, get(chain[0]).score)
assert.deepEqual(
  fixed.comparisons.slice(0, 2).map((c) => [c.kind, c.outcome]),
  [
    ['champion', 'tied'],
    ['previous', 'tied'],
  ],
)
unique(fixed.comparisons.slice(0, 2).map((c) => c.baselineId))
console.log('Matched nine routes, seven Vertex fits, 89 bootstrap intervals and 13 BigQuery views.')

const { quality, bindings, interactions, monthly, timing, results, revisit, rules } =
  await evidence('ready-browser')
for (const test of [quality, bindings, interactions, monthly, timing]) {
  assert.deepEqual(test.errors, [])
  for (const view of test.results ?? test.views ?? []) {
    assert.deepEqual(view.violations, [])
    assert.equal(view.overflow, false)
  }
}
assert.deepEqual(interactions.violations, [])
assert.equal(interactions.catalog.id, chain[0])
assert.equal(interactions.catalog.action, 'handoff')
assert.deepEqual(monthly.server, {
  unknownUri: 400,
  changedDigest: 409,
  otherEnvironment: 404,
})
assert.ok(monthly.recovered && timing.interrupted && timing.newReview && !timing.submitted)
assert.equal(bindings.previews, 2)
assert.equal(quality.results.length, 112)
for (const width of [390, 1024, 1366, 1440]) {
  const views = quality.results.filter((v) => v.width === width)
  assert.equal(views.length, 28)
  unique(views.map((v) => v.name))
  assert.ok(views.every((v) => v.heading && v.tables === 0))
}
assert.deepEqual(
  results.map((r) => r.id),
  [fixed.id, ...chain.slice(1)],
)
for (const result of results) {
  const r = get(result.id)
  for (const key of ['score', 'modelVersion', 'eligible', 'metric']) assert.equal(result[key], r[key])
  assert.equal(result.rows, r.testRows)
  assert.equal(result.artifactCount, r.artifacts)
  assert.equal(result.card.sha256, r.card.sha256)
  assert.equal(result.card.generation, r.card.generation)
  assert.deepEqual(result.search, {
    requested: 3,
    archived: 3,
    optuna: 3,
    baselines: 2,
  })
  assert.deepEqual(result.apiParity, ['comparison', 'execution', 'resolved', 'runtime', 'metrics'])
  assert.ok(result.viewer === 'isolated' && result.downloadVerified && result.parity)
  assert.equal(result.unauthenticated, 401)
  assert.equal(result.unknownArtifact, 404)
}

// Tie the visible counts to the executed runs and recompute the operating rates.
assert.deepEqual(revisit.issued, chain)
assert.deepEqual(
  revisit.results.map((r) => r.id),
  [...chain, fixed.id],
)
assert.equal(revisit.repeatPreflights, 2)
assert.equal(revisit.commands, 0)
function counts(m, rows) {
  assert.equal(m.sample_count, rows)
  assert.equal(m.tp + m.tn + m.fp + m.fn, rows)
  assert.equal(m.alert_count, m.tp + m.fp)
  assert.equal(m.precision, m.alert_count ? m.tp / m.alert_count : null)
  assert.equal(m.recall, m.tp / (m.tp + m.fn))
}
for (const m of revisit.results) {
  const run = get(m.id)
  assert.equal(m.stage, run.environment)
  assert.equal(m.cutoff, run.cutoff)
  counts(m, run.testRows)
}
assert.equal(rules.accessibilityScans, 4)
assert.equal(rules.commands, 0)
assert.ok(rules.unchanged && rules.preflights === 2)
assert.deepEqual(
  rules.previews.map((v) => v.rule),
  [
    { deployment: 'best_f_beta', beta: 0.7 },
    { deployment: 'min_cost', fp_cost: 2, fn_cost: 9 },
    { deployment: 'precision_at_min_recall', min_recall: 0.82 },
    { deployment: 'recall_at_min_precision', min_precision: 0.65 },
    { deployment: 'recall_at_max_alert_rate', max_alert_rate: 0.18 },
    { min_confidence: 0.67 },
  ],
)
for (const p of rules.previews) {
  assert.equal(p.rows, get(p.run).selectionRows)
  assert.equal(p.patients, 120)
  assert.match(p.revision, sha)
  const m = p.metrics
  if ('min_confidence' in p.rule) {
    assert.equal(get(p.run).model, 'state')
    assert.equal(p.cutoff, p.rule.min_confidence)
    assert.equal(m.accepted_count + m.review_count, p.rows)
    assert.equal(m.coverage, m.accepted_count / p.rows)
    continue
  }
  assert.equal(p.run, chain[0])
  assert.equal(m.threshold, p.cutoff)
  counts(m, p.rows)
  assert.equal(m.alert_rate, m.alert_count / p.rows)
  if ('min_recall' in p.rule) assert.ok(m.recall >= p.rule.min_recall)
  if ('min_precision' in p.rule) assert.ok(m.precision >= p.rule.min_precision)
  if ('max_alert_rate' in p.rule) assert.ok(m.alert_rate <= p.rule.max_alert_rate)
}

const sample = await evidence('ready-metric-check')
const ajv = new Ajv({ strict: false })
addFormats(ajv)
const validate = ajv.compile(
  JSON.parse(
    await readFile(
      new URL('../public/contracts/workbench/metric-check-v1.schema.json', import.meta.url),
      'utf8',
    ),
  ),
)
assert.ok(validate(sample), ajv.errorsText(validate.errors))
const { value: report } = contracts['metric-check'].parse(sample)
const {
  runId,
  previewRule,
  development,
  finalMetrics,
  ok,
  checks,
  options,
  testRows,
  selectionRows,
  selectionPatients,
} = report
assert.equal(runId, chain[0])
assert.equal(report.configuration, get(runId).configurationHash)
assert.equal(report.basisId, get(runId).basisId)
assert.equal(report.splitId, get(runId).splitId)
assert.equal(report.modelVersion, get(runId).modelVersion)
assert.deepEqual(checks, get(runId).checks)
assert.equal(finalMetrics.test.roc_auc, get(runId).score)
assert.equal(finalMetrics.test.threshold, get(runId).cutoff)
counts(finalMetrics.test, testRows)
assert.equal(
  report.revision,
  digest({
    evidence: report.evidence,
    q: { runId, previewRule },
    result: { ok, checks, options, testRows, selectionRows, selectionPatients },
    finalMetrics,
    terms: development,
  }),
)
assert.equal(report.evidence.length, 7)
for (const f of report.evidence) {
  assert.ok(f.uri.startsWith(get(runId).card.uri.replace(/model_card\.html$/, '')))
  assert.match(f.generation, /^[0-9]{16,}$/)
  assert.match(f.sha256, sha)
}
const cost = rules.previews[1]
const multi = rules.previews[5]
assert.deepEqual(rules.recoveries, [
  { runId: cost.run, previewRule: cost.rule },
  { runId: multi.run, previewCutoff: multi.rule.min_confidence },
])
assert.equal(sample.provenance.revision, report.revision)
assert.equal(sample.id, report.runId)
assert.equal(options.length, 15)
assert.equal(report.revision, cost.revision)
assert.deepEqual(previewRule, cost.rule)
assert.deepEqual(development.rules.preview, previewRule)
assert.deepEqual(options.find((o) => o.name === 'preview').metrics, cost.metrics)
assert.equal(development.positiveClass, 'admitted')
assert.ok(development.classOrder.includes(development.positiveClass))
assert.equal(development.pricing.fp_cost, 2)
assert.equal(development.pricing.fn_cost, 9)
assert.equal(Object.keys(development.pricing.perRow).length, options.length)
for (const { name, metrics: m } of options) {
  if (m) counts(m, selectionRows)
  assert.equal(development.pricing.perRow[name], m ? (m.fp * 2 + m.fn * 9) / selectionRows : null)
}
console.log(
  'Matched browser reports, six development previews, every displayed error cost and all three issuances.',
)

const ids = [],
  passIds = [],
  builds = []
function verifyBrowser(b) {
  const { browser } = b
  builds.push(b.build)
  assert.equal(b.project, 'foundation-main-42jk')
  assert.equal(b.region, 'us-central1')
  assert.ok(Date.parse(b.startTime) < Date.parse(b.finishTime))
  assert.match(b.graph, sha)
  assert.equal(b.legacy, '72ff0d83cc28a480eebc699def2506b2ff9e3be1')
  assert.equal(browser.runs.length, 5)
  ids.push(...browser.runs.map((r) => r.id), browser.cancellation.run)
  assert.equal(b.healthpipe, pin)
  assert.equal(b.status, 'SUCCESS')
  assert.equal(browser.passed, 2)
  assert.deepEqual(browser.errors, [])
  assert.deepEqual(browser.cancellation.errors, [])
  assert.deepEqual(browser.cancellation.states, ['running', 'cancel requested', 'cancelled'])
  for (const result of [browser, browser.cancellation])
    assert.deepEqual(result.catalog, { pending: 0, quarantined: 0 })
  const selected = stages.map((env) => browser.runs.find((r) => r.environment === env && r.revision === 1))
  assert.ok(selected.every((r) => r.execution === 'succeeded' && r.card === 'verified'))
  assert.equal(selected[1].source, selected[0].id)
  assert.equal(selected[1].retryOf, browser.runs.find((r) => r.execution === 'failed').id)
  assert.equal(selected[2].source, selected[1].id)
  assert.deepEqual(selected[2].approvals, ['training', 'acceptance', 'handoff'])
  assert.ok(selected[2].handoff && browser.downloads.run === selected[2].id)
  assert.deepEqual(browser.downloads.validated, [
    'requested',
    'resolved',
    'execution',
    'comparison',
    'runtime',
    'evaluation',
    'run',
    'receipt',
    'approvals',
    'artifacts',
    'lineage',
    'handoff',
  ])
}

for (const suffix of ['', '-2', '-3']) {
  const b = await evidence('ready-qualification' + suffix)
  verifyBrowser(b)
  const { api } = b
  passIds.push(api.passId)
  assert.deepEqual(api.catalog, { pending: 0, quarantined: 0 })
  assert.equal(api.runs.length, 13)
  ids.push(...api.runs.map((r) => r.id))
  const success = api.runs.filter((r) => r.execution === 'succeeded')
  assert.equal(success.length, 11)
  assert.equal(api.runs.filter((r) => r.execution === 'cancelled').length, 2)
  for (const r of success) {
    assert.ok(r.parity && r.ingestion === 'verified')
    assert.equal(r.card, r.model === 'legacy' ? 'missing' : 'verified')
    assert.equal(r.metric, { state: 'f1_macro', utilization: 'rmse' }[r.model] ?? 'roc_auc')
    assert.ok(Number.isFinite(r.score))
  }
  for (const model of ['admission', 'temporal', 'legacy', 'state', 'utilization'])
    assert.ok(success.some((r) => r.model === model))
  assert.ok(success.some((r) => r.comparisons[0] === 'worse' && r.comparisons[1] === 'improved'))
  assert.ok(success.some((r) => r.comparisons.includes('not comparable')))
  const qa = success.find((r) => r.environment === 'qa')
  const prod = success.find((r) => r.environment === 'prod')
  assert.ok(success.some((r) => r.environment === 'dev' && r.id === api.restart))
  assert.equal(qa.source, api.restart)
  assert.equal(prod.source, qa.id)
  assert.match(prod.handoff, sha)
}
const retryBuild = await evidence('ready-browser-retry')
assert.equal(retryBuild.suite, 'browser')
assert.equal(retryBuild.api, undefined)
verifyBrowser(retryBuild)
unique(ids)
unique(passIds)
unique(builds)
console.log(
  'Matched three independent Cloud Build passes and the browser regression with',
  ids.length,
  'distinct synthetic run IDs.',
)
const release = await evidence('ready-release')
assert.equal(release.catalog, catalog.catalog)
assert.equal(release.firestore, 'foundation-main-42jk/lifecycle')
assert.equal(release.project, 'foundation-main-42jk')
assert.equal(release.queryProject, release.project)
assert.equal(release.region, catalog.location)
assert.equal(release.policyVersion, '5')
assert.match(release.image, /\/workbench@sha256:[a-f0-9]{64}$/)
assert.equal(release.api.iap, true)
assert.ok(release.worker.instances > 0)
for (const role of ['api', 'worker']) {
  assert.equal(
    release[role].account,
    'lifecycle-' + role + '@' + release.project + '.iam.gserviceaccount.com',
  )
  assert.ok(release[role].revision.startsWith('lifecycle-' + role + '-'))
  assert.equal(release[role].allocation, 100)
}
console.log('Checked Cloud Run allocation, workload identities and central store references.')
