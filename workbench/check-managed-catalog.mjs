// Read-only operator reconciliation for the bounded synthetic studies. No row
// data or arbitrary table/column input is accepted. Only counts and IDs leave.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BigQuery } from '@google-cloud/bigquery'
import { connectDesktop } from './desktop.ts'

const [dir, mode] = process.argv.slice(2)
assert.ok(
  dir && (!mode || mode === '--recorded'),
  'Supply the private qualification directory and optionally --recorded.',
)
const project = 'foundation-main-42jk',
  dataset = 'lifecycle',
  location = 'us-central1'
const ledger = JSON.parse(
  await readFile(new URL('../docs/workbench/evidence/quality-gcp.json', import.meta.url), 'utf8'),
)
const read = async (file) => JSON.parse(await readFile(join(dir, file + '.json'), 'utf8'))
const pins =
  mode === '--recorded'
    ? JSON.parse(
        await readFile(new URL('../docs/workbench/evidence/ready-managed.json', import.meta.url), 'utf8'),
      ).runs
    : [...ledger.runs, ...(await Promise.all(['dev', 'qa', 'prod'].map((env) => read(env + '-verified'))))]
const ids = pins.map((v) => v.id)
assert.ok(new Set(ids).size === 7 && ids.every((id) => /^run-[0-9a-f-]{36}$/.test(id)))
async function authority() {
  const port = Number(process.env.WB_CHECK_PORT || 4393)
  const { server, launch } = await connectDesktop(port)
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  try {
    const { origin, hash } = new URL(launch)
    const res = await fetch(origin + '/api/connect', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ code: hash.slice('#connect='.length) }),
    })
    assert.equal(res.status, 200)
    const state = await fetch(origin + '/api/wb/state', {
      headers: { origin, cookie: res.headers.get('set-cookie').split(';')[0] },
    })
    assert.equal(state.status, 200)
    return await state.json()
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
const state = await authority()
assert.equal(state.mode, 'cloud')
assert.equal(state.catalog.project, project)
assert.equal(state.catalog.queryProject, project)
assert.equal(state.catalog.dataset, dataset)
assert.equal(state.catalog.location, location)
assert.deepEqual(state.sync, { pending: 0, quarantined: 0 }, 'Reconcile pending projection events first.')
const runs = state.runs.filter((r) => ids.includes(r.id))
assert.equal(runs.length, ids.length)
for (const pin of pins) {
  const r = runs.find((r) => r.id === pin.id)
  assert.equal(r.resolved.dataset.sensitivity, 'synthetic')
  assert.equal(r.resolved.hash, pin.configurationHash)
  assert.equal(r.receipt.selectedModel.id, pin.modelVersion)
  assert.equal(r.ingestion, 'verified')
}
const fields = {
  runs: 'entity_id AS run_id, operation_id, execution, ingestion, evaluation, external_job, config_hash, runtime_account, source_commit, source_run, binding_revision, assignment_id, basis_id, selected_model, accepted_revision, card',
  attempts: 'run_id, operation_id, attempt, execution, external_job',
  promotions: 'run_id, operation_id, source_run, destination, config_hash, execution',
  versions: 'run_id, selected_model, source_commit',
  bases: 'run_id, basis_id, assignment_id, scored_rows, patients, task',
  splits: 'run_id, assignment_id, split_role, used, row_count',
  metrics: 'run_id, basis_id, metric, source, score_text',
  comparisons: 'run_id, decision_hash, metric, direction, eligible, incumbent_revision',
  baselines:
    'run_id, comparator_kind, baseline_id, comparable, outcome, CAST(candidate_score AS STRING) AS candidate, CAST(baseline_score AS STRING) AS baseline, CAST(improvement AS STRING) AS improvement',
  champions: 'run_id, champion_revision',
  handoffs: 'run_id, champion_revision, verified_digest',
  approvals: 'run_id, gate, approved',
  artifacts: 'run_id, relative_path, object_uri, generation, sha256, size_bytes',
}
const collections = {}
const evidence = {
  schemaVersion: 1,
  checkedAt: new Date().toISOString(),
  catalog: project + '.' + dataset,
  location,
  views: {},
  runs: [],
}
const client = new BigQuery({ projectId: project })
const numeric = (value) => (value == null ? null : Number(value))
async function collect(name) {
  const filter = name === 'runs' ? 'entity_id' : 'run_id'
  const sort =
    {
      metrics: ',source,metric',
      artifacts: ',relative_path',
      splits: ',split_role',
      baselines: ',comparator_kind',
      approvals: ',gate',
    }[name] ?? ''
  const table =
    String.fromCharCode(96) + project + '.' + dataset + '.wb_' + name + '_v1' + String.fromCharCode(96)
  const query =
    'SELECT model, environment, revision, event_id, ' +
    fields[name] +
    ' FROM ' +
    table +
    ' WHERE environment IN UNNEST(@environments) AND ' +
    filter +
    ' IN UNNEST(@ids) AND revision=latest_revision ORDER BY run_id' +
    sort +
    ', event_id LIMIT 1025'
  const options = {
    query,
    location,
    useLegacySql: false,
    params: { ids, environments: ['dev', 'qa', 'prod'] },
    jobTimeoutMs: 60000,
    maximumBytesBilled: '268435456',
    useQueryCache: false,
  }
  const [dry] = await client.createQueryJob({ ...options, dryRun: true })
  const bytes = Number(dry.metadata.statistics.totalBytesProcessed)
  assert.ok(bytes <= Number(options.maximumBytesBilled))
  const [job] = await client.createQueryJob(options)
  const [rows] = await job.getQueryResults({ maxResults: 1025 })
  assert.ok(rows.length < 1025, 'Unexpected record count')
  for (const v of rows) {
    const r = runs.find((x) => x.id === v.run_id)
    assert.ok(r && r.model === v.model && r.environment === v.environment && v.revision > 0)
  }
  evidence.views[name] = { job: job.id, rows: rows.length, dryRunBytes: bytes }
  collections[name] = rows
  console.log(name, rows.length)
}
function check(r) {
  const id = r.id
  const rows = (name) => collections[name].filter((x) => x.run_id === id)
  const one = (name, accept = () => true) => {
    const matches = rows(name).filter(accept)
    assert.equal(matches.length, 1, 'Missing or duplicate canonical ' + name + ' for ' + id)
    return matches[0]
  }
  const run = one('runs'),
    attempt = one('attempts'),
    version = one('versions'),
    basis = one('bases'),
    decision = one('comparisons')
  for (const ref of [run, attempt]) {
    assert.equal(ref.operation_id, r.operationId)
    assert.equal(ref.execution, r.execution)
    assert.equal(ref.external_job, r.resolved.job)
  }
  assert.equal(attempt.attempt, r.attempt)
  assert.equal(run.binding_revision, r.resolved.binding.revision)
  assert.equal(run.runtime_account, r.resolved.settings.runner)
  assert.equal(run.config_hash, r.resolved.hash)
  assert.equal(run.card, r.card)
  assert.equal(run.evaluation, r.evaluation)
  assert.equal(run.ingestion, r.ingestion)
  assert.equal(run.source_run, r.request.sourceRunId ?? null)
  assert.equal(run.accepted_revision, r.accepted?.revision ?? null)
  assert.equal(rows('promotions').length, r.request.sourceRunId ? 1 : 0)
  if (r.request.sourceRunId) {
    const promotion = one('promotions')
    assert.equal(promotion.destination, r.environment)
    assert.equal(promotion.config_hash, r.resolved.hash)
    assert.equal(promotion.source_run, r.request.sourceRunId)
    assert.equal(promotion.execution, 'succeeded')
    assert.equal(promotion.operation_id, r.operationId)
  }
  for (const item of [run, version]) {
    assert.equal(item.source_commit, r.resolved.pipeline.commit)
    assert.equal(item.selected_model, r.receipt.selectedModel.id)
  }
  assert.equal(basis.task, r.receipt.task)
  assert.equal(basis.scored_rows, r.receipt.basis.rows)
  assert.equal(basis.patients, r.receipt.basis.patients)
  for (const item of [run, basis]) {
    assert.equal(item.basis_id, r.receipt.basis.id)
    assert.equal(item.assignment_id, r.receipt.split.id)
  }
  assert.equal(rows('splits').length, 5)
  for (const role of r.receipt.split.roles) {
    const entry = one('splits', (x) => x.split_role === role.name)
    assert.equal(entry.used, role.used)
    assert.equal(entry.row_count, role.rows)
    assert.equal(entry.assignment_id, r.receipt.split.id)
  }
  let observations = 0,
    nulls = 0
  for (const [source, series] of Object.entries({
    candidate: r.receipt.metrics,
    pipeline_internal: r.receipt.internal,
    dummy: r.receipt.dummy,
  })) {
    for (const [key, recorded] of Object.entries(series)) {
      const entry = one('metrics', (x) => x.source === source && x.metric === key)
      assert.equal(entry.basis_id, r.receipt.basis.id)
      assert.equal(numeric(entry.score_text), recorded, source + ' / ' + key + ' / ' + id)
      observations++
      if (recorded == null) nulls++
    }
  }
  assert.equal(rows('metrics').length, observations)
  assert.equal(decision.decision_hash, r.decision.hash)
  assert.equal(decision.metric, r.decision.policy.metric)
  assert.equal(decision.direction, r.decision.policy.direction)
  assert.equal(decision.eligible, r.decision.eligible)
  assert.equal(decision.incumbent_revision, r.decision.incumbentRevision)
  assert.equal(rows('baselines').length, r.decision.comparisons.length)
  for (const comparison of r.decision.comparisons) {
    const entry = one('baselines', (x) => x.comparator_kind === comparison.kind)
    assert.equal(entry.baseline_id, comparison.baselineId ?? null)
    assert.equal(entry.outcome, comparison.outcome)
    assert.equal(entry.comparable, comparison.comparable)
    for (const key of ['candidate', 'baseline', 'improvement'])
      assert.equal(numeric(entry[key]), comparison[key])
  }
  assert.equal(rows('artifacts').length, r.receipt.artifacts.length)
  for (const a of r.receipt.artifacts) {
    const entry = one('artifacts', (x) => x.relative_path === a.path)
    assert.equal(entry.object_uri, a.uri)
    assert.equal(entry.generation, a.generation)
    assert.equal(entry.sha256, a.sha256)
    assert.equal(entry.size_bytes, a.size)
  }
  assert.equal(rows('approvals').length, r.approvals.length)
  assert.equal(r.approvals.length, 0)
  assert.equal(rows('champions').length, r.accepted ? 1 : 0)
  assert.equal(rows('handoffs').length, r.handoff ? 1 : 0)
  if (r.accepted) {
    assert.equal(one('champions').champion_revision, r.accepted.revision)
    assert.equal(one('handoffs').champion_revision, r.accepted.revision)
    assert.equal(one('handoffs').verified_digest, r.handoff.digest)
  }
  evidence.runs.push({
    id,
    environment: r.environment,
    model: r.model,
    observations,
    nulls,
    artifacts: r.receipt.artifacts.length,
    decision: r.decision.hash,
    runRevision: run.revision,
  })
}
try {
  const names = Object.keys(fields)
  for (let i = 0; i < names.length; i += 3) await Promise.all(names.slice(i, i + 3).map(collect))
  runs.forEach(check)
  assert.equal(collections.promotions.length, 2)
  assert.equal(collections.champions.length, 3)
  assert.equal(collections.handoffs.length, 3)
  await writeFile(join(dir, 'managed-catalog.json'), JSON.stringify(evidence, null, 2) + '\n', {
    mode: 0o600,
  })
  console.log('All seven catalog records matched the operational decisions and authorized receipts.')
} catch (error) {
  console.error(
    error instanceof assert.AssertionError
      ? error.message.slice(0, 360)
      : String(error?.message).slice(0, 160),
  )
  process.exitCode = 1
}
