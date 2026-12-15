// Offline integrity and consistency checks for the recorded acceptance evidence.
// Reinspect providers with the live checks documented in docs/workbench/quality.md.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { safeData } from '../server/workbench/core.ts'
import { contracts } from '../server/workbench/schemas.ts'
import { readMonthly } from '../server/workbench/monthly.ts'

const raw = (name) =>
  readFile(new URL('../docs/workbench/evidence/quality-' + name + '.json', import.meta.url))
async function read(name) {
  const bytes = await raw(name)
  const doc = JSON.parse(bytes)
  safeData(doc)
  assert.doesNotMatch(
    bytes.toString(),
    /accounts\.google\.com:\d+|@gmail\.|wb_session|#connect=|"(patient_id|encounter_id|predictions)"\s*:/i,
  )
  return doc
}
const sha = /^[a-f0-9]{64}$/
const unique = (items) => assert.equal(new Set(items).size, items.length)
const live = await read('gcp')
const { runs, failed, handoff, history, submission, catalogTest } = live
assert.deepEqual(live.cloud.sync, { pending: 0, quarantined: 0 })
assert.equal(runs.length, 4)
assert.deepEqual(new Set(runs.map((r) => r.task)), new Set(['binary', 'multiclass', 'regression']))
assert.equal(new Set(runs.map((r) => r.model)).size, 3)
assert.equal(failed.length, 2)
for (const failure of failed) {
  assert.equal(failure.jobState, 'PIPELINE_STATE_FAILED')
  assert.equal(failure.imagePermissionDenied, true)
  assert.equal(failure.taskCount, 0)
}
unique([...runs, ...failed].map((r) => r.id))
unique(runs.map((r) => r.operation))
unique(runs.map((r) => r.modelVersion))
unique(runs.map((r) => r.configurationHash))
unique(runs.flatMap((r) => r.tasks.map((t) => t.customJob)))
for (const r of runs) {
  assert.equal(r.environment, 'dev')
  assert.equal(r.project, 'ml-lifecycle-dev')
  assert.equal(r.quota, 2)
  assert.equal(r.job, 'projects/' + r.project + '/locations/' + r.region + '/pipelineJobs/' + r.id)
  assert.equal(r.jobState, 'PIPELINE_STATE_SUCCEEDED')
  assert.equal(r.tasks.length, 2)
  assert.match(r.tasks[0].name, /train/)
  assert.equal(r.tasks[1].name, 'nbconvert')
  for (const task of r.tasks) {
    assert.equal(task.state, 'SUCCEEDED')
    assert.ok(Date.parse(task.start) < Date.parse(task.end))
    assert.match(task.customJob, /^projects\/[0-9]+\/locations\/us-central1\/customJobs\/[0-9]+$/)
  }
  assert.equal(r.pipeline.cache, false)
  assert.match(r.pipeline.hash, sha)
  assert.match(r.pipeline.commit, /^[a-f0-9]{40}$/)
  for (const image of [r.pipeline.trainImage, r.pipeline.renderImage])
    assert.match(image, /@sha256:[0-9a-f]{64}$/)
  assert.deepEqual(r.pipeline.resources, { cpu: 2, memory: 8 })
  assert.match(r.data.fingerprint, sha)
  assert.match(r.data.splitId, sha)
  assert.match(r.data.basisId, sha)
  assert.deepEqual(
    r.data.roles.map((role) => role.name),
    ['train', 'tune', 'calibration', 'threshold', 'test'],
  )
  assert.ok(r.data.roles.every((role) => typeof role.used === 'boolean' && role.rows > 0))
  assert.equal(
    r.data.roles.reduce((n, role) => n + role.rows, 0),
    r.data.rows,
  )
  assert.equal(r.rows, r.data.roles.at(-1).rows)
  assert.equal(r.training.requested, r.training.archived)
  assert.equal(r.training.requested, r.training.types.filter((t) => t === 'Optuna').length)
  assert.equal(r.training.failed, 0)
  assert.equal(r.training.completed, r.training.total)
  assert.match(r.training.configSha256, sha)
  assert.match(r.configurationHash, sha)
  assert.equal(r.ingestion, 'verified')
  assert.equal(r.parity, true)
  assert.equal(r.viewer, 'isolated')
  assert.equal(r.unauthenticated, 401)
  assert.equal(r.unknownArtifact, 404)
  assert.equal(r.downloadVerified, true)
  assert.ok(r.card.size > 0 && r.artifactCount > 1)
  assert.ok(r.card.uri.endsWith('/' + r.model + '/' + r.environment + '/runs/' + r.id + '/model_card.html'))
  assert.equal(typeof r.card.generation, 'string')
  assert.match(r.card.generation, /^[1-9][0-9]+$/)
  assert.match(r.card.sha256, sha)
  assert.ok(Number.isFinite(r.score))
}
const first = runs.find((r) => r.id === history.id),
  challenger = runs.find((r) => r.id === submission.id)
assert.equal(first.retryOf, failed[1].id)
assert.equal(failed[1].retryOf, failed[0].id)
assert.equal(first.attempt, 3)
const queued = runs.find((r) => r.task === 'regression')
assert.ok(queued.createdAt < first.finishedAt && queued.startedAt >= first.finishedAt)
assert.ok(runs.find((r) => r.task === 'multiclass').finishedAt > queued.startedAt)
assert.equal(first.incumbent, 0)
assert.equal(first.eligible, true)
assert.equal(first.comparisons[0].baseline, null)
assert.equal(history.action, 'handoff')
assert.equal(handoff.revision, 1)
assert.equal(handoff.verified, true)
assert.equal(handoff.tamperRejected, true)
assert.match(handoff.digest, sha)
assert.deepEqual(submission.duplicate, [200, challenger.operation])
assert.ok(submission.lostAckRecovered && submission.conflict === 409)
assert.equal(challenger.data.basisId, first.data.basisId)
assert.notEqual(challenger.training.requested, first.training.requested)
assert.equal(challenger.score, first.score)
assert.equal(challenger.incumbent, handoff.revision)
assert.equal(challenger.eligible, false)
assert.deepEqual(
  challenger.comparisons.map((c) => c.kind),
  ['champion', 'previous', 'internal', 'dummy'],
)
for (const c of challenger.comparisons.slice(0, 2)) {
  assert.equal(c.baselineId, first.id)
  assert.equal(c.baseline, first.score)
  assert.equal(c.outcome, 'tied')
  assert.equal(c.improvement, 0)
  assert.ok(c.improvement < challenger.margin)
}
assert.equal(catalogTest.status, 'passed')
assert.equal(catalogTest.championRevision, 2)
assert.equal(catalogTest.simultaneousModels, 20)
assert.equal(catalogTest.overlappingGrants, 62)
assert.equal(catalogTest.distinctPagedEvents, catalogTest.simultaneousModels)
assert.ok(
  catalogTest.quarantinedSyntheticEvent && catalogTest.duplicateReplays && catalogTest.resourcesRemoved,
)
console.log(
  'Archived Dev evidence verified for 4 Vertex fits, 2 provider failures, 8 executed tasks, selection and catalog reconciliation.',
)

const checks = await read('cloud-checks')
const { browser, api, monthly } = checks
assert.equal(browser.step, 'passed')
assert.match(browser.overallBuild, /failed in the separate API step/)
assert.equal(browser.passed, 2)
assert.deepEqual(browser.errors, [])
const prod = browser.runs.find((r) => r.environment === 'prod')
assert.ok(prod.handoff && prod.card === 'verified')
assert.deepEqual(prod.approvals, ['training', 'acceptance', 'handoff'])
assert.equal(prod.id, browser.downloads.run)
assert.equal(new Set(browser.downloads.validated).size, 12)
assert.deepEqual(browser.cancellation.states, ['running', 'cancel requested', 'cancelled'])
assert.deepEqual(browser.cancellation.errors, [])
assert.equal(api.overallBuild, 'passed')
assert.equal(api.accepted.length, 13)
assert.ok(api.accepted.some((r) => r.id === api.restart))
assert.deepEqual(
  new Set(api.accepted.map((r) => r.model)),
  new Set(['state', 'utilization', 'legacy', 'admission', 'temporal']),
)
assert.deepEqual(new Set(api.accepted.map((r) => r.environment)), new Set(['dev', 'qa', 'prod']))
unique(
  [...api.accepted, ...browser.runs, ...runs, ...failed].map((r) => r.id).concat(browser.cancellation.run),
)
for (const test of [api, browser, browser.cancellation])
  assert.deepEqual(test.catalog, { pending: 0, quarantined: 0 })
console.log('Verified the independent Cloud Build API and browser records, including 12 download types.')
assert.notEqual(monthly.publish, monthly.retry)
assert.deepEqual(monthly.receipt, monthly.retriedReceipt)
const source = await raw('monthly-source')
assert.equal(source.length, monthly.receipt.size)
const doc = contracts['monthly-report'].parse(await read('monthly'))
const { registration, report, revision } = doc.value
assert.equal(revision, monthly.receipt.sha256)
assert.equal(registration.sha256, revision)
assert.equal(doc.provenance.revision, revision)
assert.ok(registration.uri.endsWith('/' + monthly.receipt.file + '#' + monthly.receipt.generation))
assert.deepEqual(readMonthly(source, registration), report)
assert.equal(report.months.length, monthly.receipt.months)
for (const m of report.months) {
  assert.equal(Object.keys(m.files).length, monthly.receipt.feeds)
  assert.deepEqual(
    Object.values(m.checks)
      .map((c) => c.count)
      .sort(),
    [0, 1, 1, 1, 1],
  )
}
console.log('The published monthly export matches the verified GCS bytes and both publication receipts.')

const projection = await read('projection')
assert.equal(projection.catalog, live.cloud.project + '.' + live.cloud.catalog)
assert.equal(projection.location, live.cloud.location)
assert.ok(Date.parse(projection.checkedAt) >= Date.parse(live.observedAt))
const attempts = runs.length + failed.length
const count = runs.length
assert.deepEqual(Object.fromEntries(Object.entries(projection.views).map(([key, v]) => [key, v.rows])), {
  attempts,
  runs: attempts,
  versions: count,
  metrics: count,
  splits: runs.reduce((n, r) => n + r.data.roles.length, 0),
  bases: count,
  artifacts: count,
  baselines: runs.reduce((n, r) => n + r.comparisons.length, 0),
  comparisons: count,
  handoffs: 1,
  champions: 1,
})
unique(Object.values(projection.views).map((q) => q.jobId))
for (const v of Object.values(projection.views)) {
  assert.ok(v.estimatedBytes > 0 && v.estimatedBytes <= 268435456)
  assert.match(v.jobId, /^[a-f0-9-]{36}$/)
}
assert.equal(projection.verified.length, count)
for (const r of runs) {
  const row = projection.verified.find((record) => record.id === r.id)
  assert.ok(row && row.revision > 0)
  if (row.id === history.id) assert.equal(row.revision, history.latestRevision)
  assert.equal(row.metric, r.metric)
  assert.equal(row.score, String(r.score))
  assert.equal(row.roles, r.data.roles.length)
  assert.equal(row.comparisons, r.comparisons.length)
  assert.equal(row.objects, r.artifactCount)
  assert.equal(row.generation, r.card.generation)
}
assert.deepEqual(projection.handoff, { id: history.id, digest: handoff.digest, revision: handoff.revision })
console.log('Matched 11 BigQuery query summaries to Dev attempts, model scores, artifacts and handoff.')

const desktop = await read('browser')
assert.equal(desktop.project, live.cloud.project)
assert.equal(desktop.environment, first.environment)
const { quality, interactions, bindings, monthly: feeds, timing } = desktop.checks
for (const suite of Object.values(desktop.checks)) {
  assert.deepEqual(suite.errors, [])
  const cases = suite.results ?? suite.views
  if (!cases) continue
  assert.equal(suite.scans, cases.filter((v) => v.scanned !== false).length)
  for (const v of cases) {
    assert.equal(v.overflow, false)
    assert.equal(v.tables ?? 0, 0)
    assert.deepEqual(v.violations, [])
  }
}
assert.equal(quality.results.length, 80)
for (const width of [1366, 1024, 390, 1440]) {
  const cases = quality.results.filter((c) => c.width === width)
  assert.equal(cases.length, 20)
  unique(cases.map((c) => c.name))
  assert.ok(cases.every((v) => v.heading && v.scanned === [1366, 390].includes(width)))
}
assert.equal(interactions.scans, interactions.scanned.length)
assert.deepEqual(interactions.violations, [])
assert.deepEqual(interactions.catalog, history)
assert.equal(bindings.previews, 2)
assert.deepEqual(feeds.actions, ['download', 'copy'])
assert.deepEqual(feeds.server, { unknownUri: 400, changedDigest: 409, otherEnvironment: 404 })
assert.equal(feeds.recovered, true)
const durationMs = Date.parse(first.finishedAt) - Date.parse(first.startedAt)
assert.deepEqual(timing.samples, [{ runId: first.id, finishedAt: first.finishedAt, durationMs }])
assert.equal(timing.medianMs, durationMs)
assert.equal(timing.reviewedDeadline, Math.ceil((1.5 * durationMs) / 1000))
assert.ok(timing.newReview && timing.interrupted && timing.previews === 2 && timing.exports === 1)
assert.equal(timing.submitted, false)
assert.equal(
  desktop.scans,
  Object.values(desktop.checks).reduce((n, suite) => n + suite.scans, 0),
)
assert.equal(desktop.scans, 62)
console.log('Verified Chrome records for 80 layouts, 62 axe scans, recovery, settings and timing review.')

const qualification = await read('qualification')
assert.equal(qualification.project, live.cloud.project)
assert.equal(qualification.region, live.cloud.location)
assert.equal(qualification.status, 'SUCCESS')
assert.ok(Date.parse(qualification.startTime) < Date.parse(qualification.finishTime))
assert.equal(qualification.legacy, live.appBase)
assert.equal(qualification.healthpipe, first.pipeline.commit)
const { browser: ui, api: integration } = qualification
for (const check of [integration, ui, ui.cancellation]) {
  assert.deepEqual(check.catalog, { pending: 0, quarantined: 0 })
}
assert.equal(ui.mode, 'local')
assert.equal(ui.passed, 2)
assert.equal(ui.runs.length, 5)
assert.deepEqual(ui.errors, [])
assert.deepEqual(ui.cancellation.errors, [])
assert.deepEqual(ui.cancellation.states, ['running', 'cancel requested', 'cancelled'])
const issued = ui.runs.find((r) => r.id === ui.downloads.run)
assert.equal(issued.environment, 'prod')
assert.ok(issued.handoff && issued.revision === 1)
assert.deepEqual(issued.approvals, ['training', 'acceptance', 'handoff'])
assert.deepEqual(new Set(ui.downloads.validated), new Set(browser.downloads.validated))
const qa = ui.runs.find((r) => r.id === issued.source)
assert.equal(qa.environment, 'qa')
assert.equal(qa.execution, 'succeeded')
assert.deepEqual(qa.approvals, ['acceptance'])
const unsuccessful = ui.runs.find((r) => r.id === qa.retryOf)
assert.equal(unsuccessful.execution, 'failed')
assert.equal(unsuccessful.source, qa.source)
assert.equal(ui.runs.find((r) => r.id === qa.source).environment, 'dev')
const { runs: cases, restart } = integration
assert.equal(cases.length, 13)
unique([
  ...[...cases, ...ui.runs, ...api.accepted, ...browser.runs, ...runs, ...failed].map((r) => r.id),
  browser.cancellation.run,
  ui.cancellation.run,
])
unique(cases.map((r) => r.operation))
const fitted = cases.filter((r) => r.execution === 'succeeded')
assert.equal(fitted.length, 11)
assert.equal(cases.filter((r) => r.execution === 'cancelled').length, 2)
assert.equal(new Set(fitted.map((r) => r.model)).size, 5)
unique(fitted.map((r) => r.version))
for (const r of fitted) {
  assert.ok(Number.isFinite(r.score) && r.rows > 0 && r.parity && r.ingestion === 'verified')
  if (r.model === 'legacy') {
    assert.equal(r.template, qualification.graph)
    assert.equal(r.card, 'missing')
    assert.equal(r.cardSha, undefined)
  } else {
    assert.equal(r.card, 'verified')
    assert.match(r.cardSha, sha)
  }
}
const recovered = fitted.find((r) => r.id === restart)
const tie = fitted.find((r) => r.comparisons[0] === 'tied')
assert.equal(recovered.environment, 'dev')
assert.equal(tie.score, recovered.score)
assert.equal(tie.config, recovered.config)
assert.deepEqual(tie.timingSamples, [recovered.id])
assert.ok(fitted.some((r) => r.comparisons[0] === 'worse' && r.comparisons[1] === 'improved'))
assert.ok(fitted.some((r) => r.comparisons[1] === 'not comparable'))
const promoted = fitted.find((r) => r.environment === 'prod')
assert.match(promoted.handoff, sha)
const promotedFrom = fitted.find((r) => r.id === promoted.source)
assert.equal(promotedFrom.environment, 'qa')
assert.equal(promotedFrom.source, recovered.id)
unique([recovered, promotedFrom, promoted].map((r) => r.config))
console.log('Combined Cloud Build evidence passed for fresh onboarding, retraining, recovery and timing.')
