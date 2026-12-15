// Operator-only, read-only reconciliation of the four documented synthetic Dev
// outcomes. Do not grant general BigQuery read access to dashboard users for this test.
import assert from 'node:assert/strict'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BigQuery } from '@google-cloud/bigquery'

const { cloud, runs, failed, history, handoff } = JSON.parse(
  await readFile(new URL('../docs/workbench/evidence/quality-gcp.json', import.meta.url), 'utf8'),
)
assert.equal(cloud.project, 'foundation-main-42jk')
assert.equal(cloud.queryProject, cloud.project)
assert.equal(cloud.location, 'us-central1')
assert.equal(cloud.catalog, 'lifecycle')
assert.equal(runs.length, 4)
const client = new BigQuery({ projectId: cloud.queryProject })
const successful = runs.map((r) => r.id)
const all = [...successful, ...failed.map((r) => r.id)]
assert.ok(all.every((id) => /^run-[0-9a-f-]{36}$/.test(id)))
const details = {
  runs: 'entity_id, revision, model, operation_id, attempt, execution, ingestion, evaluation, card, source_commit, execution_project, region, external_job, config_hash, dataset_id, assignment_id, basis_id, selected_model, eligible',
  attempts: 'run_id, operation_id, attempt, execution, external_job',
  versions: 'run_id, selected_model, source_commit',
  bases: 'run_id, basis_id, assignment_id, task, scored_rows',
  splits: 'run_id, split_role, used, row_count, assignment_id',
  metrics: 'run_id, basis_id, metric, source, score_text',
  comparisons: 'run_id, metric, direction, eligible, incumbent_revision',
  baselines:
    'run_id, comparator_kind, comparable, outcome, CAST(candidate_score AS STRING) AS candidate, CAST(baseline_score AS STRING) AS baseline, CAST(improvement AS STRING) AS improvement',
  artifacts:
    'run_id, COUNT(*) AS objects, COUNT(DISTINCT relative_path) AS paths, COUNTIF(generation IS NULL OR NOT REGEXP_CONTAINS(generation, r"^[0-9]+$") OR sha256 IS NULL OR NOT REGEXP_CONTAINS(sha256, r"^[a-f0-9]{64}$")) AS missing, MAX(IF(relative_path="model_card.html", generation, NULL)) AS generation, MAX(IF(relative_path="model_card.html", sha256, NULL)) AS digest, MAX(IF(relative_path="model_card.html", object_uri, NULL)) AS uri',
  champions: 'run_id, champion_revision',
  handoffs: 'run_id, verified_digest, champion_revision',
}
const queries = Object.entries(details).map(([name, fields]) => {
  const table =
    String.fromCharCode(96) +
    cloud.project +
    '.' +
    cloud.catalog +
    '.wb_' +
    name +
    '_v1' +
    String.fromCharCode(96)
  const key = name === 'runs' ? 'entity_id' : 'run_id'
  const ids = ['runs', 'attempts'].includes(name) ? all : successful
  const extra =
    name === 'artifacts'
      ? ' GROUP BY run_id'
      : name === 'metrics'
        ? " AND source='candidate' AND metric IN ('roc_auc','rmse','f1_macro')"
        : ''
  const query =
    'SELECT ' +
    fields +
    ' FROM ' +
    table +
    ' WHERE environment=@environment AND ' +
    key +
    ' IN UNNEST(@ids) AND revision=latest_revision' +
    extra +
    ' ORDER BY ' +
    key +
    ' LIMIT 256'
  return {
    name,
    options: {
      query,
      params: { environment: 'dev', ids },
      location: cloud.location,
      useLegacySql: false,
      maximumBytesBilled: '268435456',
      jobTimeoutMs: 60000,
      useQueryCache: false,
    },
  }
})
const evidence = {
  schemaVersion: 1,
  checkedAt: new Date().toISOString(),
  catalog: cloud.project + '.' + cloud.catalog,
  location: cloud.location,
  views: {},
  verified: [],
}
async function load(name, options) {
  const [plan] = await client.createQueryJob({ ...options, dryRun: true })
  const bytes = Number(plan.metadata.statistics.totalBytesProcessed)
  assert.ok(bytes <= Number(options.maximumBytesBilled))
  const [job] = await client.createQueryJob(options)
  const [result] = await job.getQueryResults({ maxResults: 256 })
  assert.ok(result.length < 256)
  evidence.views[name] = { jobId: job.id, estimatedBytes: bytes, rows: result.length }
  console.log(name, result.length)
  return [name, result]
}
async function main() {
  const data = {}
  for (let n = 0; n < queries.length; n += 3) {
    const pairs = await Promise.all(queries.slice(n, n + 3).map(({ name, options }) => load(name, options)))
    Object.assign(data, Object.fromEntries(pairs))
  }
  function one(name, id, select = () => true) {
    const matches = data[name].filter((row) => (row.run_id ?? row.entity_id) === id && select(row))
    assert.equal(matches.length, 1, name + ' for ' + id)
    return matches[0]
  }
  for (const r of [...runs, ...failed]) {
    const summary = one('runs', r.id),
      attempt = one('attempts', r.id)
    for (const row of [summary, attempt]) {
      assert.equal(row.external_job, r.job)
      assert.equal(row.attempt, r.attempt)
      assert.equal(row.execution, r.execution)
      assert.equal(row.operation_id, summary.operation_id)
    }
  }
  for (const r of runs) {
    const id = r.id
    const run = one('runs', id)
    const pin = one('versions', id)
    const basis = one('bases', id)
    const comparison = one('comparisons', id)
    const score = one('metrics', id, (row) => row.metric === r.metric)
    const inventory = one('artifacts', id)
    assert.equal(run.model, r.model)
    assert.equal(run.operation_id, r.operation)
    assert.equal(run.execution_project, r.project)
    assert.equal(run.region, r.region)
    assert.equal(run.evaluation, r.evaluation)
    assert.equal(run.ingestion, 'verified')
    assert.equal(run.card, 'verified')
    assert.equal(run.config_hash, r.configurationHash)
    assert.equal(run.dataset_id, r.data.id)
    assert.equal(run.eligible, r.eligible)
    for (const row of [run, pin]) {
      assert.equal(row.selected_model, r.modelVersion)
      assert.equal(row.source_commit, r.pipeline.commit)
    }
    assert.equal(basis.task, r.task)
    assert.equal(basis.scored_rows, r.rows)
    for (const row of [run, basis, score]) assert.equal(row.basis_id, r.data.basisId)
    for (const row of [run, basis]) assert.equal(row.assignment_id, r.data.splitId)
    for (const role of r.data.roles) {
      const split = one('splits', id, (row) => row.split_role === role.name)
      assert.equal(split.assignment_id, r.data.splitId)
      assert.equal(split.used, role.used)
      assert.equal(split.row_count, role.rows)
    }
    assert.equal(score.source, 'candidate')
    assert.notEqual(score.score_text, null)
    assert.equal(Number(score.score_text), r.score)
    assert.equal(comparison.metric, r.metric)
    assert.equal(comparison.direction, r.task === 'regression' ? 'minimize' : 'maximize')
    assert.equal(comparison.eligible, r.eligible)
    assert.equal(comparison.incumbent_revision, r.incumbent)
    for (const ref of r.comparisons) {
      const match = one('baselines', id, (row) => row.comparator_kind === ref.kind)
      assert.equal(match.comparable, ref.comparable)
      assert.equal(match.outcome, ref.outcome)
      assert.notEqual(match.candidate, null)
      assert.equal(Number(match.candidate), r.score)
      for (const field of ['baseline', 'improvement'])
        assert.equal(match[field] === null ? null : Number(match[field]), ref[field])
    }
    assert.equal(inventory.missing, 0)
    assert.equal(inventory.paths, r.artifactCount)
    assert.equal(inventory.objects, r.artifactCount)
    assert.equal(inventory.generation, r.card.generation)
    assert.equal(inventory.digest, r.card.sha256)
    assert.equal(inventory.uri, r.card.uri)
    evidence.verified.push({
      id,
      revision: run.revision,
      metric: r.metric,
      score: score.score_text,
      roles: r.data.roles.length,
      comparisons: r.comparisons.length,
      objects: inventory.objects,
      generation: inventory.generation,
    })
  }
  const issue = one('handoffs', history.id)
  const champion = one('champions', history.id)
  assert.equal(issue.verified_digest, handoff.digest)
  assert.equal(issue.champion_revision, handoff.revision)
  assert.equal(champion.champion_revision, handoff.revision)
  assert.equal(one('runs', history.id).revision, history.latestRevision)
  evidence.handoff = { id: history.id, digest: issue.verified_digest, revision: issue.champion_revision }
  const output = process.env.WB_QUALITY_SCREENSHOTS
  if (output) {
    await mkdir(output, { recursive: true, mode: 0o700 })
    await writeFile(join(output, 'projection.json'), JSON.stringify(evidence, null, 2) + '\n')
  }
  console.log(
    'Verified',
    Object.keys(data).length,
    'catalog views,',
    evidence.verified.length,
    'successful runs,',
    failed.length,
    'failures and handoff issuance.',
  )
}
main().catch((err) => {
  // Never log request headers or SDK credential objects.
  console.error(
    err instanceof assert.AssertionError
      ? err.stack
      : 'Check the selected BigQuery project, region and ADC. ' +
          String(err.code ?? 'unknown') +
          ' ' +
          String(err.message).slice(0, 200),
  )
  process.exitCode = 1
})
