import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { promisify } from 'node:util'
import { z } from 'zod'
import environments from '../../infra/environments.json'
import receipt from '../../public/datasets/patient-observations.json'

function sql(name: string): string {
  return readFileSync(new URL('../../bigquery/' + name, import.meta.url), 'utf8')
}

const schema = sql('schema.sql').replaceAll('CREATE TABLE IF NOT EXISTS ', 'CREATE TEMP TABLE ')
const input = sql('manual_rows.sql')
const score = sql('measured_score.sql')
const registration = sql('register.sql')
// BigQuery scopes temporary functions to the whole script, across every transaction.
const start = registration.indexOf('BEGIN TRANSACTION;')
assert.ok(start > 0)
const functions = registration.slice(0, start)
const register = registration.slice(start)
const rows = z.array(z.record(z.string(), z.unknown()))
const project = process.env.BQ_TEST_PROJECT ?? environments.project_id
const location = process.env.BQ_TEST_LOCATION ?? environments.region
assert.match(project, /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/)
assert.match(location, /^[a-z0-9-]+$/i)
const flags = ['--quiet', '--project_id=' + project, '--location=' + location]

async function bq({ script, dryRun, dataset }: { script: string; dryRun: boolean; dataset?: string }): Promise<string> {
  const args = [...flags, '--format=json']
  if (dataset) args.push('--dataset_id=' + dataset)
  args.push('query', '--use_legacy_sql=false', '--maximum_bytes_billed=1073741824')
  if (dryRun) args.push('--dry_run')
  return new Promise((resolve, reject) => {
    const job = execFile('bq', args, { encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) reject(new Error([stdout, stderr, error.message].filter(Boolean).join('\n')))
      else resolve(stdout)
    })
    job.stdin?.end(script)
  })
}

async function trial(...steps: string[]): Promise<{
  lineage: z.infer<typeof rows>
  deliveries: z.infer<typeof rows>
  comparisons: z.infer<typeof rows>
  awaiting: z.infer<typeof rows>
}> {
  const script = [schema, input, functions, ...steps, sql('review.sql')].join('\n')
  await bq({ script, dryRun: true })
  const result = z.array(z.unknown()).parse(JSON.parse(await bq({ script, dryRun: false })))
  const [lineage, deliveries, comparisons, awaiting] = z.tuple([rows, rows, rows, rows]).parse(result.slice(-4))
  return { lineage, deliveries, comparisons, awaiting }
}

function rejectBatch(message: string): string {
  return `BEGIN
    ${register}
    RAISE USING MESSAGE = 'The invalid batch committed';
  EXCEPTION WHEN ERROR THEN
    IF NOT CONTAINS_SUBSTR(@@error.message, '${message}') THEN RAISE; END IF;
    ROLLBACK TRANSACTION;
  END;`
}

const modelId = 'centroid-bc91722829cf311265c44a7a9e25843963e47b046696cf714c9012c690053232'
const datasetId = 'gcs-dataset-' + receipt.dataset.sha256
const saved = receipt.assignments.find(a => a.method === 'patient_time')
assert.ok(saved)
const splitId = 'gcs-split-' + saved.id

describe('Manual BigQuery registration', { concurrency: 3 }, () => {
  it('stages both input worksheets from the permanent trial table definitions', async (t) => {
    const script = [
      input,
      'CREATE TEMP TABLE first_batch AS SELECT (SELECT COUNT(*) FROM entered_splits) AS initial_splits;',
      score,
      `SELECT initial_splits, (SELECT COUNT(*) FROM entered_splits) AS second_splits,
         (SELECT score FROM entered_scores) AS measured FROM first_batch;`,
    ].join('\n')
    // Keep the original read-only trial fixture available. An explicit project instead
    // gets a unique scratch schema owned by this test and no shared trial dependency.
    const scratch = Boolean(process.env.BQ_TEST_PROJECT)
    const dataset = scratch ? 'wb_worksheet_' + randomUUID().replaceAll('-', '') : 'model_lifecycle_schema_trial_01'
    if (scratch) {
      const cli = promisify(execFile)
      const target = project + ':' + dataset
      await cli('bq', [...flags, 'mk', '--dataset', '--default_table_expiration=86400', target])
      // Only a successful creation above can register cleanup. No caller-supplied
      // dataset name or attached resource can reach this branch.
      t.after(async () => { await cli('bq', [...flags, 'rm', '-r', '-f', '-d', target]) })
      const definitions = sql('schema.sql')
      await bq({ script: definitions, dataset, dryRun: true })
      await bq({ script: definitions, dataset, dryRun: false })
    }
    await bq({ script, dataset, dryRun: true })
    const result = z.array(z.unknown()).parse(JSON.parse(await bq({ script, dataset, dryRun: false })))
    assert.deepEqual(result.at(-1), [{ initial_splits: '3', second_splits: '0', measured: '0.659035426100892641' }])
  })

  it('registers duplicate input once and retains the first receipt when a later receipt adds a split', async () => {
    const { lineage, deliveries, comparisons, awaiting } = await trial(
      `CREATE TEMP TABLE later_split AS SELECT * FROM entered_splits WHERE method = 'patient';
       DELETE FROM entered_splits WHERE method = 'patient';
       INSERT INTO entered_snapshots SELECT * FROM entered_snapshots;
       INSERT INTO entered_submissions SELECT * FROM entered_submissions;`,
      register,
      `INSERT INTO entered_splits SELECT * FROM later_split;
       UPDATE entered_snapshots SET first_registration = object_pin('gs://fixture/later.json', '2', REPEAT('2', 64)) WHERE TRUE;
       UPDATE entered_splits SET first_registration = object_pin('gs://fixture/later.json', '2', REPEAT('2', 64)) WHERE TRUE;`,
      register,
      `ASSERT (SELECT COUNT(*) = 1 AND LOGICAL_AND(first_registration.sha256 = '${receipt.registration.sha256}') FROM dataset_snapshots);
       ASSERT (SELECT COUNT(*) = 3 AND COUNTIF(first_registration.generation = '2' AND method = 'patient') = 1
         AND COUNTIF(first_registration.sha256 = '${receipt.registration.sha256}') = 2 FROM split_assignments);`,
    )
    assert.equal(lineage.length, 1)
    const expected = {
      model_version_id: modelId, training_lineage: 'matched', declared_snapshot: datasetId, declared_split: splitId,
      observation_count: String(receipt.snapshot.profile.rows), patient_count: String(receipt.snapshot.profile.patients),
      coverage_start: receipt.snapshot.profile.start, coverage_end: receipt.snapshot.profile.end,
      labels_through: receipt.snapshot.labels_through, method: saved.method,
      training_rows: String(saved.audit.counts.training.rows), validation_rows: String(saved.audit.counts.validation.rows),
      held_out_rows: String(saved.audit.counts.held_out_evaluation.rows), excluded_rows: String(saved.audit.excluded_rows),
      split_manifest: { uri: saved.manifest.uri, generation: saved.manifest.generation, sha256: saved.manifest.sha256 },
    }
    for (const [column, value] of Object.entries(expected)) assert.deepEqual(lineage[0][column], value, column)
    assert.deepEqual(deliveries, [])
    assert.deepEqual(comparisons, [])
    assert.deepEqual(awaiting.map(m => m.model_version_id), [modelId])
  })

  it('registers the measured score once and compares only measurements with the same basis', async () => {
    const { comparisons, awaiting } = await trial(
      register, score,
      'INSERT INTO entered_scores SELECT * FROM entered_scores;',
      `INSERT INTO entered_scores
       SELECT r.* REPLACE (kind AS evaluation_run_ref, BIGNUMERIC '0' AS score,
         IF(kind = 'new-spec', object_pin('gs://fixture/spec.json', '2', REPEAT('a', 64)), scoring_spec) AS scoring_spec,
         IF(kind = 'new-population', REPEAT('b', 64), population_sha256) AS population_sha256)
       FROM entered_scores r CROSS JOIN UNNEST(['repeat', 'new-spec', 'new-population']) kind;`,
      register,
    )
    assert.deepEqual(awaiting, [])
    assert.equal(comparisons.length, 3)
    const groups = comparisons.map(c => rows.parse(c.measurements))
    assert.deepEqual(groups.map(g => g.length).sort(), [1, 1, 2])
    const comparable = groups.find(g => g.length === 2)
    assert.ok(comparable)
    assert.deepEqual(comparable.map(m => m.score).sort(), ['0', '0.659035426100892641'])
    for (const row of comparisons) {
      assert.equal(row.metric_id, 'roc_auc')
      assert.equal(row.evaluation_split_version_id, splitId)
      assert.equal(row.scored_rows, '1340')
    }
  })

  it('keeps undeclared and unresolved training visible and matches delivery files by their complete pins', async () => {
    const { lineage, deliveries } = await trial(
      `INSERT INTO entered_submissions
       SELECT m.* REPLACE ('other-project' AS model_project_id) FROM entered_submissions m;
       INSERT INTO entered_submissions
       SELECT m.* REPLACE ('unreported' AS model_version_id, 'no-lineage' AS pipeline_run_ref, NULL AS training)
       FROM entered_submissions m WHERE model_project_id = 'hospitalization-30d';
       INSERT INTO entered_deliveries
       SELECT model_project_id, '2026-10', object_pin(REPLACE(f.uri, 'observations.parquet', 'ready.json'), '7', REPEAT('7', 64)),
         [f, object_pin(REPLACE(f.uri, 'observations.parquet', 'unmatched.parquet'), '8', REPEAT('8', 64))],
         labels_through, FALSE, published_at
       FROM entered_snapshots CROSS JOIN UNNEST(batch_inputs) f;
       INSERT INTO entered_snapshots
       SELECT s.* REPLACE (CONCAT('gcs-dataset-', digest) AS dataset_version_id,
         object_pin(CONCAT('gs://fixture/', digest), '1', digest) AS manifest,
         [object_pin(f.uri, IF(change = 'generation', '1', f.generation), IF(change = 'digest', digest, f.sha256))] AS batch_inputs)
       FROM entered_snapshots s CROSS JOIN UNNEST(batch_inputs) f
       CROSS JOIN UNNEST([STRUCT('generation' AS change, REPEAT('a', 64) AS digest), ('digest', REPEAT('b', 64))]);`,
      register,
    )
    assert.deepEqual(lineage.map(m => m.training_lineage).sort(), ['matched', 'pending registration', 'unreported'])
    assert.equal(lineage.find(m => m.model_project_id === 'other-project')?.declared_split, splitId)
    assert.deepEqual(deliveries.map(d => d.dataset_version_id), [datasetId, null])
    assert.equal(deliveries[0].sha256, receipt.snapshot.batch[0].sha256)
  })

  const invalidBatches = [
    {
      error: 'different immutable data',
      input: "UPDATE entered_submissions SET report.generation = '2' WHERE TRUE;",
    },
    {
      error: 'complete registration receipt pin',
      input: "UPDATE entered_snapshots SET first_registration.generation = '' WHERE TRUE;",
    },
    {
      error: 'new dataset definition version',
      input: `UPDATE entered_snapshots SET dataset_version_id = CONCAT('gcs-dataset-', REPEAT('c', 64)),
         manifest = object_pin('gs://fixture/changed.json', '3', REPEAT('c', 64)),
         source_columns = ARRAY(SELECT AS STRUCT c.name, IF(c.name = 'age_years', 'Float64', c.source_type) AS source_type
           FROM UNNEST(source_columns) c) WHERE TRUE;`,
    },
    {
      error: 'registered held-out split',
      input: score + `\nUPDATE entered_scores SET evaluation_split_version_id = (SELECT split_version_id FROM split_assignments WHERE method = 'time'),
        scored_rows = (SELECT held_out_rows FROM split_assignments WHERE method = 'time') WHERE TRUE;`,
    },
  ]
  for (const invalid of invalidBatches) {
    it('rolls back the entire batch on ' + invalid.error, async () => {
      const { lineage, deliveries, comparisons } = await trial(
        register, invalid.input,
        `INSERT INTO entered_deliveries
         SELECT model_project_id, '2026-10', object_pin(REPLACE(f.uri, 'observations.parquet', 'ready.json'), '7', REPEAT('7', 64)),
           [f], labels_through, FALSE, published_at FROM dataset_snapshots CROSS JOIN UNNEST(batch_inputs) f;`,
        rejectBatch(invalid.error),
        'ASSERT (SELECT COUNT(*) = 1 FROM dataset_snapshots);',
      )
      assert.equal(lineage.length, 1)
      assert.equal(lineage[0].report_generation, '1796534172984140')
      assert.deepEqual(deliveries, [])
      assert.deepEqual(comparisons, [])
    })
  }
})
