-- Model Lifecycle: a manual BigQuery exercise for project ml-lifecycle-shared, region us-central1.
-- Run all statements in one query. The tables belong to this script.
-- Start with the verified receipt and training run. To try other data, edit the manual inputs below.

-- One completed delivery per project and batch ID.
CREATE TEMP TABLE data_deliveries (
  model_project_id STRING NOT NULL,
  batch_id STRING NOT NULL,
  marker STRUCT<uri STRING, generation STRING, sha256 STRING> NOT NULL,
  files ARRAY<STRUCT<uri STRING, generation STRING, sha256 STRING>>,
  labels_through DATE NOT NULL,
  is_correction BOOL NOT NULL,
  finalized_at TIMESTAMP NOT NULL
)
CLUSTER BY model_project_id, batch_id;

-- One immutable publication per project and dataset version. Source types use the receipt's names.
CREATE TEMP TABLE dataset_snapshots (
  model_project_id STRING NOT NULL,
  dataset_version_id STRING NOT NULL,
  dataset_key STRING NOT NULL,
  definition_version INT64 NOT NULL,
  parent_dataset_version_id STRING,
  manifest STRUCT<uri STRING, generation STRING, sha256 STRING> NOT NULL,
  first_registration STRUCT<uri STRING, generation STRING, sha256 STRING> NOT NULL,
  batch_inputs ARRAY<STRUCT<uri STRING, generation STRING, sha256 STRING>>,
  source_columns ARRAY<STRUCT<name STRING, source_type STRING>>,
  grain_columns ARRAY<STRING>,
  features ARRAY<STRING>,
  target STRING NOT NULL,
  target_definition STRING NOT NULL,
  horizon_days INT64 NOT NULL,
  coverage_start DATE NOT NULL,
  coverage_end DATE NOT NULL,
  labels_through DATE NOT NULL,
  observation_count INT64 NOT NULL,
  patient_count INT64 NOT NULL,
  published_at TIMESTAMP NOT NULL
)
CLUSTER BY model_project_id, dataset_version_id, dataset_key;

-- One saved assignment of a snapshot's rows per project and split version.
CREATE TEMP TABLE split_assignments (
  model_project_id STRING NOT NULL,
  split_version_id STRING NOT NULL,
  dataset_version_id STRING NOT NULL,
  method STRING NOT NULL,
  manifest STRUCT<uri STRING, generation STRING, sha256 STRING> NOT NULL,
  split_policy STRUCT<uri STRING, generation STRING, sha256 STRING> NOT NULL,
  first_registration STRUCT<uri STRING, generation STRING, sha256 STRING> NOT NULL,
  training_rows INT64 NOT NULL,
  validation_rows INT64 NOT NULL,
  held_out_rows INT64 NOT NULL,
  excluded_rows INT64 NOT NULL
)
CLUSTER BY model_project_id, split_version_id, dataset_version_id;

-- One nominated model per project and pipeline run. Model version is a second unique key.
CREATE TEMP TABLE model_submissions (
  model_project_id STRING NOT NULL,
  pipeline_run_ref STRING NOT NULL,
  model_version_id STRING NOT NULL,
  report_schema_version STRING NOT NULL,
  report STRUCT<uri STRING, generation STRING, sha256 STRING> NOT NULL,
  artifact_manifest STRUCT<uri STRING, generation STRING, sha256 STRING> NOT NULL,
  model_uri STRING NOT NULL,
  framework STRING NOT NULL,
  training STRUCT<dataset_version_id STRING, split_version_id STRING, target STRING, horizon_days INT64>,
  run_completed_at TIMESTAMP NOT NULL
)
CLUSTER BY model_project_id, model_version_id, pipeline_run_ref;

-- One scalar metric per project, evaluation run, model version and metric ID.
CREATE TEMP TABLE evaluation_results (
  model_project_id STRING NOT NULL,
  evaluation_run_ref STRING NOT NULL,
  model_version_id STRING NOT NULL,
  metric_id STRING NOT NULL,
  evaluation_split_version_id STRING NOT NULL,
  scoring_spec STRUCT<uri STRING, generation STRING, sha256 STRING> NOT NULL,
  population_sha256 STRING NOT NULL,
  scored_rows INT64 NOT NULL,
  score BIGNUMERIC NOT NULL,
  report STRUCT<uri STRING, generation STRING, sha256 STRING> NOT NULL,
  measured_at TIMESTAMP NOT NULL
)
CLUSTER BY model_project_id, model_version_id, evaluation_split_version_id, metric_id;

-- Manual input worksheet. Run together with register.sql in the same query.
-- Select zero rows to copy column types and order from either permanent or temporary tables.
-- Replace or extend the VALUES below to try another batch. Use actual source timestamps.
CREATE OR REPLACE TEMP TABLE entered_deliveries AS SELECT * FROM data_deliveries WHERE FALSE;
CREATE OR REPLACE TEMP TABLE entered_snapshots AS SELECT * FROM dataset_snapshots WHERE FALSE;
CREATE OR REPLACE TEMP TABLE entered_splits AS SELECT * FROM split_assignments WHERE FALSE;
CREATE OR REPLACE TEMP TABLE entered_submissions AS SELECT * FROM model_submissions WHERE FALSE;
CREATE OR REPLACE TEMP TABLE entered_scores AS SELECT * FROM evaluation_results WHERE FALSE;

CREATE TEMP FUNCTION object_pin(uri STRING, generation STRING, sha256 STRING)
AS (STRUCT(uri AS uri, generation AS generation, sha256 AS sha256));

BEGIN
  DECLARE project_key STRING DEFAULT 'hospitalization-30d';
  DECLARE dataset_root STRING DEFAULT 'gs://ml-lifecycle-shared-model-lifecycle-demo/hospitalization-30d';
  DECLARE dataset_id STRING DEFAULT 'gcs-dataset-93b16d1679d1a5a185535f8157cbe7ad63a49553a19305252d1e4370d8b73ea6';
  DECLARE registration_ref DEFAULT
    object_pin('gs://ml-lifecycle-shared-model-lifecycle-demo/hospitalization-30d/registrations/1ae420884553a8c670d108ed2a8f0cddd699f6f5309ac0850e0be04500cf5224.json',
      '1796440785198556', '1ae420884553a8c670d108ed2a8f0cddd699f6f5309ac0850e0be04500cf5224');

  -- public/datasets/patient-observations.json is a registration receipt.
  -- Its snapshot.batch lists inputs added by this publication. Its manifest covers the full snapshot.
  INSERT INTO entered_snapshots (
    model_project_id, dataset_version_id, dataset_key, definition_version,
    parent_dataset_version_id, manifest, first_registration, batch_inputs,
    source_columns, grain_columns, features, target, target_definition, horizon_days, coverage_start, coverage_end, labels_through,
    observation_count, patient_count, published_at
  )
  VALUES (
    project_key, dataset_id, 'gs://ml-lifecycle-shared-model-lifecycle-demo/hospitalization-30d/model_data/', 1,
    'gcs-dataset-8f35152c73920faaba8dd3d73649ff398a530a9e39bb4aa8413718267fd4d709',
    object_pin('gs://ml-lifecycle-shared-model-lifecycle-demo/hospitalization-30d/datasets/93b16d1679d1a5a185535f8157cbe7ad63a49553a19305252d1e4370d8b73ea6/manifest.json',
      '1796440777332768', '93b16d1679d1a5a185535f8157cbe7ad63a49553a19305252d1e4370d8b73ea6'),
    registration_ref,
    [object_pin('gs://ml-lifecycle-shared-model-lifecycle-demo/hospitalization-30d/incoming/batch=2026-10/observations.parquet',
      '1796440767669121', 'd46b66b528bc39e7f7e320aea73e213fc87449401f4e61c7bc365196018bc310')],
    [STRUCT('admissions_90d' AS name, 'Int32' AS source_type), ('age_years', 'Int32'),
     ('chronic_conditions', 'Int32'), ('ed_visits_30d', 'Int32'), ('feature_cutoff_date', 'Date'),
     ('hospitalized_30d', 'Int8'), ('label_available_date', 'Date'), ('outpatient_visits_90d', 'Int32'),
     ('patient_id', 'String'), ('prediction_date', 'Date')],
    ['patient_id', 'prediction_date'],
    ['age_years', 'chronic_conditions', 'outpatient_visits_90d', 'ed_visits_30d', 'admissions_90d'],
    'hospitalized_30d', 'Any synthetic hospital admission on days 1 through 30 after prediction_date.',
    30, DATE '2026-05-01', DATE '2026-10-31', DATE '2026-11-30',
    50112, 576, TIMESTAMP('2026-12-05T03:19:37.337000+00:00')
  );

  -- assignment.id identifies saved membership. manifest.sha256 identifies the manifest bytes.
  INSERT INTO entered_splits (
    model_project_id, split_version_id, dataset_version_id, method,
    manifest, split_policy, first_registration,
    training_rows, validation_rows, held_out_rows, excluded_rows
  )
  SELECT
    project_key, CONCAT('gcs-split-', a.assignment_id), dataset_id, a.method,
    object_pin(CONCAT(dataset_root, '/assignments/', a.assignment_id, '/manifest.json'), a.generation, a.digest),
    object_pin('gs://ml-lifecycle-shared-model-lifecycle-demo/hospitalization-30d/definitions/6c24ea6b0cd649ccd4bb019fc8009e2f3feb00302bf8e04ac48333b0f3d0b09d.json',
      '1796440780804224', '6c24ea6b0cd649ccd4bb019fc8009e2f3feb00302bf8e04ac48333b0f3d0b09d'),
    registration_ref, a.training_rows, a.validation_rows, a.held_out_rows, a.excluded_rows
  FROM UNNEST([
    STRUCT('patient' AS method,
     'aeb5f4d19a29ab7a3091d0d2467a5b363e5d2157d9974c262e97d260fe8c6bf1' AS assignment_id,
     '1796440782100910' AS generation, 'de765fc899d20a9f89a35b1be952c3226d22ebf9ba16c1a5d0c2d50af04179c7' AS digest,
     35295 AS training_rows, 7713 AS validation_rows, 7104 AS held_out_rows, 0 AS excluded_rows),
    ('time',
     '82f5950e0fd1a2d8292ae2907231399acd84f8c8122f54c09e6a6d2bb300ed78',
     '1796440783522699', 'd8da2e02304c2903649a032046b160c38ed34ba5e764f156b72e201b24310715',
     16171, 8106, 9408, 16427),
    ('patient_time',
     'c0d0bd8c179d5d697e3f70ccf270e7ec63ac215ac5eb36f697c1d948203c958a',
     '1796440785003741', '8e78109c3dda7ca9b8318c42901bf6a7df1919f87ff53dcec3fe665a8720dd47',
     11428, 1222, 1340, 36122)
  ]) AS a;

  -- The successful Vertex run declared the following output and report SHA-256.
  -- The artifact manifest digest was computed over the pinned manifest bytes.
  INSERT INTO entered_submissions (
    model_project_id, pipeline_run_ref, model_version_id, report_schema_version,
    report, artifact_manifest, model_uri, framework, training, run_completed_at
  )
  VALUES (
    project_key,
    'projects/100000000000/locations/us-central1/pipelineJobs/ml-challenger-dev-20261205-02',
    'centroid-bc91722829cf311265c44a7a9e25843963e47b046696cf714c9012c690053232', '1.0',
    object_pin('gs://ml-lifecycle-shared-ml-challenger-dev/hospitalization-30d/vertex/100000000000/ml-challenger-dev-20261205-02/publish-challenger_2926982364972187648/challenger',
      '1796534172984140', 'dc3895fb5a0c652a4572c083a3841a646015a9c64f300ed5707a960f127e2b3c'),
    object_pin('gs://ml-lifecycle-shared-ml-challenger-dev/hospitalization-30d/vertex/100000000000/ml-challenger-dev-20261205-02/publish-challenger_2926982364972187648/artifacts-bc91722829cf311265c44a7a9e25843963e47b046696cf714c9012c690053232.json',
      '1796534172855434', 'bc91722829cf311265c44a7a9e25843963e47b046696cf714c9012c690053232'),
    'gs://ml-lifecycle-shared-ml-challenger-dev/hospitalization-30d/vertex/100000000000/ml-challenger-dev-20261205-02/fit-sample-model_-3990546662668894208/model',
    'nearest-centroid',
    STRUCT(dataset_id AS dataset_version_id,
      'gcs-split-c0d0bd8c179d5d697e3f70ccf270e7ec63ac215ac5eb36f697c1d948203c958a' AS split_version_id,
      'hospitalized_30d' AS target, 30 AS horizon_days),
    TIMESTAMP('2026-12-06T05:16:31.861407Z')
  );

  -- Optional manual inputs. Supply your own pins and uncomment the relevant INSERT.
  -- The first batch contains only the receipt and training report. measured_score.sql is a separate batch.
  -- INSERT INTO entered_deliveries
  --   (model_project_id, batch_id, marker, files, labels_through, is_correction, finalized_at)
  -- VALUES (project_key, '<batch ID>', object_pin('<ready URI>', '<generation>', '<sha256>'),
  --   [object_pin('<Parquet URI>', '<generation>', '<sha256>')],
  --   DATE '<watermark>', FALSE, TIMESTAMP('<marker creation time>'));

  -- INSERT INTO entered_scores
  --   (model_project_id, evaluation_run_ref, model_version_id, metric_id, evaluation_split_version_id,
  --    scoring_spec, population_sha256, scored_rows, score, report, measured_at)
  -- VALUES (project_key, '<evaluation run>', '<model version>', '<metric>', '<held-out split version>',
  --   object_pin('<scoring spec URI>', '<generation>', '<sha256>'), '<population sha256>',
  --   <rows actually scored>, BIGNUMERIC '<measured value>',
  --   object_pin('<measured report URI>', '<generation>', '<sha256>'), TIMESTAMP('<measurement time>'));
END;

-- Precede this file with manual_rows.sql (or your own five typed entered_* tables).
-- One operator submits one batch at a time. Each immutable row is inserted once.
CREATE TEMP FUNCTION complete_pin(p STRUCT<uri STRING, generation STRING, sha256 STRING>)
AS (COALESCE(
  REGEXP_CONTAINS(p.uri, r'^gs://[^/]+/.+$')
  AND REGEXP_CONTAINS(p.generation, r'^[1-9][0-9]*$')
  AND REGEXP_CONTAINS(p.sha256, r'^[0-9a-f]{64}$'), FALSE));

BEGIN TRANSACTION;

-- Arrays of file pins are sets. Give them a stable order for replay comparison.
UPDATE entered_deliveries d SET files = ARRAY(
  SELECT AS STRUCT f.uri, f.generation, f.sha256 FROM UNNEST(d.files) f ORDER BY f.uri, f.generation
) WHERE TRUE;
UPDATE entered_snapshots d SET
  batch_inputs = ARRAY(
    SELECT AS STRUCT f.uri, f.generation, f.sha256 FROM UNNEST(d.batch_inputs) f ORDER BY f.uri, f.generation
  ),
  source_columns = ARRAY(
    SELECT AS STRUCT c.name, c.source_type FROM UNNEST(d.source_columns) c ORDER BY c.name
  )
WHERE TRUE;

-- On replay the stored first_registration wins, but every incoming receipt must still be pinned.
ASSERT NOT EXISTS (
  SELECT 1 FROM entered_snapshots WHERE NOT complete_pin(first_registration)
  UNION ALL SELECT 1 FROM entered_splits WHERE NOT complete_pin(first_registration)
) AS 'Each entered snapshot or split needs a complete registration receipt pin';

-- Collapse identical input rows before matching. Keep rows with conflicting fields for the checks below.
MERGE data_deliveries d USING (SELECT DISTINCT * FROM entered_deliveries) s
ON d.model_project_id = s.model_project_id AND d.batch_id = s.batch_id
WHEN NOT MATCHED THEN INSERT ROW;

MERGE dataset_snapshots d USING (SELECT DISTINCT * FROM entered_snapshots) s
ON d.model_project_id = s.model_project_id AND d.dataset_version_id = s.dataset_version_id
WHEN NOT MATCHED THEN INSERT ROW;

MERGE split_assignments d USING (SELECT DISTINCT * FROM entered_splits) s
ON d.model_project_id = s.model_project_id AND d.split_version_id = s.split_version_id
WHEN NOT MATCHED THEN INSERT ROW;

MERGE model_submissions d USING (SELECT DISTINCT * FROM entered_submissions) s
ON d.model_project_id = s.model_project_id AND d.pipeline_run_ref = s.pipeline_run_ref
WHEN NOT MATCHED THEN INSERT ROW;

MERGE evaluation_results d USING (SELECT DISTINCT * FROM entered_scores) s
ON d.model_project_id = s.model_project_id AND d.evaluation_run_ref = s.evaluation_run_ref
   AND d.model_version_id = s.model_version_id AND d.metric_id = s.metric_id
WHEN NOT MATCHED THEN INSERT ROW;

-- Check the full immutable row, including the source generation. A different receipt can
-- republish an existing snapshot or assignment. Keep the original first_registration pin.
ASSERT (
  NOT EXISTS (SELECT TO_JSON_STRING(e) FROM entered_deliveries e
              EXCEPT DISTINCT SELECT TO_JSON_STRING(d) FROM data_deliveries d)
  AND NOT EXISTS (SELECT TO_JSON_STRING((SELECT AS STRUCT e.* EXCEPT(first_registration))) FROM entered_snapshots e
                  EXCEPT DISTINCT SELECT TO_JSON_STRING((SELECT AS STRUCT d.* EXCEPT(first_registration))) FROM dataset_snapshots d)
  AND NOT EXISTS (SELECT TO_JSON_STRING((SELECT AS STRUCT e.* EXCEPT(first_registration))) FROM entered_splits e
                  EXCEPT DISTINCT SELECT TO_JSON_STRING((SELECT AS STRUCT d.* EXCEPT(first_registration))) FROM split_assignments d)
  AND NOT EXISTS (SELECT TO_JSON_STRING(e) FROM entered_submissions e
                  EXCEPT DISTINCT SELECT TO_JSON_STRING(d) FROM model_submissions d)
  AND NOT EXISTS (SELECT TO_JSON_STRING(e) FROM entered_scores e
                  EXCEPT DISTINCT SELECT TO_JSON_STRING(d) FROM evaluation_results d)
) AS 'The existing key carries different immutable data or a different source pin';

ASSERT NOT EXISTS (
  SELECT 1 FROM data_deliveries GROUP BY model_project_id, batch_id HAVING COUNT(*) > 1
  UNION ALL SELECT 1 FROM dataset_snapshots GROUP BY model_project_id, dataset_version_id HAVING COUNT(*) > 1
  UNION ALL SELECT 1 FROM split_assignments GROUP BY model_project_id, split_version_id HAVING COUNT(*) > 1
  UNION ALL SELECT 1 FROM model_submissions GROUP BY model_project_id, pipeline_run_ref HAVING COUNT(*) > 1
  UNION ALL SELECT 1 FROM model_submissions GROUP BY model_project_id, model_version_id HAVING COUNT(*) > 1
  UNION ALL SELECT 1 FROM evaluation_results
    GROUP BY model_project_id, evaluation_run_ref, model_version_id, metric_id HAVING COUNT(*) > 1
) AS 'Duplicate logical key or model version reused by another run';

ASSERT NOT EXISTS (
  SELECT 1 FROM data_deliveries d
  WHERE TRIM(model_project_id) = '' OR TRIM(batch_id) = '' OR NOT complete_pin(marker)
    OR REGEXP_EXTRACT(marker.uri, r'/incoming/batch=([^/]+)/ready\.json$') IS DISTINCT FROM batch_id
    OR ARRAY_LENGTH(files) = 0 OR EXISTS (
      SELECT 1 FROM UNNEST(d.files) f
      WHERE NOT complete_pin(f) OR NOT ENDS_WITH(f.uri, '.parquet')
        OR REGEXP_REPLACE(f.uri, r'/[^/]+$', '') != REGEXP_REPLACE(marker.uri, r'/[^/]+$', '')
    )
    OR ARRAY_LENGTH(files) != (SELECT COUNT(DISTINCT f.uri) FROM UNNEST(d.files) f)
) AS 'A completed delivery needs a marker and a nonempty list of distinct pinned files';

ASSERT NOT EXISTS (
  SELECT 1 FROM dataset_snapshots d
  WHERE TRIM(model_project_id) = '' OR TRIM(dataset_key) = '' OR TRIM(target) = '' OR TRIM(target_definition) = ''
    OR dataset_version_id != CONCAT('gcs-dataset-', manifest.sha256)
    OR NOT complete_pin(manifest) OR NOT complete_pin(first_registration)
    OR parent_dataset_version_id = dataset_version_id
    OR definition_version < 1 OR horizon_days < 0 OR coverage_start > coverage_end
    OR patient_count < 1 OR observation_count < patient_count
    OR ARRAY_LENGTH(grain_columns) = 0 OR ARRAY_LENGTH(features) = 0
    OR ARRAY_LENGTH(source_columns) != (SELECT COUNT(DISTINCT c.name) FROM UNNEST(d.source_columns) c)
    OR EXISTS (SELECT 1 FROM UNNEST(d.source_columns) c WHERE COALESCE(TRIM(c.name), '') = ''
               OR COALESCE(TRIM(c.source_type), '') = '')
    OR EXISTS (
      SELECT name FROM UNNEST(ARRAY_CONCAT(d.grain_columns, d.features, [d.target])) AS name
      EXCEPT DISTINCT SELECT c.name FROM UNNEST(d.source_columns) c
    )
    OR ARRAY_LENGTH(grain_columns) != (SELECT COUNT(DISTINCT k) FROM UNNEST(d.grain_columns) k)
    OR ARRAY_LENGTH(features) != (SELECT COUNT(DISTINCT f) FROM UNNEST(d.features) f)
    OR d.target IN UNNEST(d.grain_columns)
    OR EXISTS (SELECT 1 FROM UNNEST(d.features) f WHERE f = d.target OR f IN UNNEST(d.grain_columns))
    OR EXISTS (SELECT 1 FROM UNNEST(d.batch_inputs) f WHERE NOT complete_pin(f))
    OR ARRAY_LENGTH(batch_inputs) != (SELECT COUNT(DISTINCT f.uri) FROM UNNEST(d.batch_inputs) f)
) AS 'Invalid snapshot identity, pins, column roles, coverage or counts';

ASSERT NOT EXISTS (
  SELECT 1 FROM dataset_snapshots
  GROUP BY model_project_id, dataset_key, definition_version
  HAVING COUNT(DISTINCT TO_JSON_STRING(STRUCT(source_columns, grain_columns, features, target, target_definition, horizon_days))) > 1
) AS 'A change in column types, roles, target or horizon needs a new dataset definition version';

ASSERT NOT EXISTS (
  SELECT 1 FROM split_assignments a
  LEFT JOIN dataset_snapshots d USING (model_project_id, dataset_version_id)
  WHERE d.dataset_version_id IS NULL OR NOT complete_pin(a.manifest)
    OR NOT complete_pin(a.split_policy) OR NOT complete_pin(a.first_registration)
    OR NOT REGEXP_CONTAINS(a.split_version_id, r'^gcs-split-[0-9a-f]{64}$')
    OR NOT ENDS_WITH(a.manifest.uri, CONCAT('/assignments/', SUBSTR(a.split_version_id, LENGTH('gcs-split-') + 1), '/manifest.json'))
    OR a.method NOT IN ('patient', 'time', 'patient_time')
    OR LEAST(a.training_rows, a.validation_rows, a.held_out_rows, a.excluded_rows) < 0
    OR a.training_rows + a.validation_rows + a.held_out_rows + a.excluded_rows != d.observation_count
) AS 'A saved split must identify its own manifest and account for its snapshot rows';

ASSERT NOT EXISTS (
  SELECT 1 FROM model_submissions m
  LEFT JOIN split_assignments a
    ON a.model_project_id = m.model_project_id AND a.split_version_id = m.training.split_version_id
  LEFT JOIN dataset_snapshots d
    ON d.model_project_id = m.model_project_id AND d.dataset_version_id = m.training.dataset_version_id
  WHERE TRIM(m.model_project_id) = '' OR TRIM(m.pipeline_run_ref) = '' OR TRIM(m.model_version_id) = ''
    OR m.report_schema_version != '1.0' OR TRIM(m.framework) = '' OR NOT STARTS_WITH(m.model_uri, 'gs://')
    OR NOT complete_pin(m.report) OR NOT complete_pin(m.artifact_manifest)
    OR (m.training IS NOT NULL AND (
      COALESCE(TRIM(m.training.dataset_version_id), '') = '' OR COALESCE(TRIM(m.training.split_version_id), '') = ''
      OR COALESCE(TRIM(m.training.target), '') = '' OR COALESCE(m.training.horizon_days, -1) < 0
      OR a.dataset_version_id != m.training.dataset_version_id
      OR d.target != m.training.target OR d.horizon_days != m.training.horizon_days
    ))
) AS 'Invalid model submission or declared lineage contradicts a registered snapshot or split';

ASSERT NOT EXISTS (
  SELECT 1 FROM evaluation_results r
  LEFT JOIN model_submissions m USING (model_project_id, model_version_id)
  LEFT JOIN split_assignments a
    ON a.model_project_id = r.model_project_id AND a.split_version_id = r.evaluation_split_version_id
  LEFT JOIN dataset_snapshots d
    ON d.model_project_id = a.model_project_id AND d.dataset_version_id = a.dataset_version_id
  WHERE m.model_version_id IS NULL OR a.split_version_id IS NULL OR m.training IS NULL
    OR m.training.split_version_id != a.split_version_id OR m.training.dataset_version_id != a.dataset_version_id
    OR TRIM(r.evaluation_run_ref) = '' OR TRIM(r.metric_id) = ''
    OR NOT complete_pin(r.scoring_spec) OR NOT complete_pin(r.report)
    OR NOT REGEXP_CONTAINS(r.population_sha256, r'^[0-9a-f]{64}$')
    OR r.scored_rows < 1 OR r.scored_rows != a.held_out_rows
    OR m.training.target != d.target OR m.training.horizon_days != d.horizon_days
) AS 'Measured evidence must name the model, its registered held-out split, scoring specification and full population';

COMMIT TRANSACTION;

-- Run these queries individually to inspect each result in the console.
-- 1. Which snapshots and saved splits did the training reports actually name?
SELECT
  m.model_project_id, m.pipeline_run_ref, m.model_version_id,
  m.training.dataset_version_id AS declared_snapshot, m.training.split_version_id AS declared_split,
  CASE
    WHEN m.training IS NULL THEN 'unreported'
    WHEN d.dataset_version_id IS NULL OR a.split_version_id IS NULL THEN 'pending registration'
    ELSE 'matched'
  END AS training_lineage,
  d.dataset_key, d.definition_version, d.target, d.horizon_days, d.coverage_start, d.coverage_end,
  d.labels_through, d.observation_count, d.patient_count, d.manifest AS snapshot_manifest,
  a.method, a.training_rows, a.validation_rows, a.held_out_rows, a.excluded_rows, a.manifest AS split_manifest,
  m.report.uri AS report_uri, m.report.generation AS report_generation, m.report.sha256 AS report_sha256,
  m.artifact_manifest.uri AS bundle_uri, m.artifact_manifest.generation AS bundle_generation,
  m.artifact_manifest.sha256 AS bundle_sha256
FROM model_submissions m
LEFT JOIN dataset_snapshots d
  ON d.model_project_id = m.model_project_id AND d.dataset_version_id = m.training.dataset_version_id
LEFT JOIN split_assignments a
  ON a.model_project_id = m.model_project_id AND a.split_version_id = m.training.split_version_id
  AND a.dataset_version_id = m.training.dataset_version_id
ORDER BY m.run_completed_at DESC;

-- 2. Which delivered file generations are listed among the inputs of a snapshot publication?
-- One row per matched file pin. An unmatched delivery stays visible.
WITH snapshot_inputs AS (
  SELECT s.model_project_id, s.dataset_version_id, f
  FROM dataset_snapshots s CROSS JOIN UNNEST(s.batch_inputs) f
)
SELECT d.model_project_id, d.batch_id, f.uri, f.generation, f.sha256, s.dataset_version_id
FROM data_deliveries d CROSS JOIN UNNEST(d.files) f
LEFT JOIN snapshot_inputs s
  ON s.model_project_id = d.model_project_id AND s.f.uri = f.uri
  AND s.f.generation = f.generation AND s.f.sha256 = f.sha256
ORDER BY d.finalized_at, d.batch_id, f.uri;

-- 3. Which measured scores share a comparison basis? Repeated scoring runs stay distinct.
SELECT model_project_id, metric_id, evaluation_split_version_id,
  scoring_spec.sha256 AS scoring_spec_sha256, population_sha256, scored_rows,
  ARRAY_AGG(STRUCT(model_version_id, evaluation_run_ref, score, measured_at)
            ORDER BY model_version_id, measured_at, evaluation_run_ref) AS measurements
FROM evaluation_results
GROUP BY model_project_id, metric_id, evaluation_split_version_id, scoring_spec_sha256,
  population_sha256, scored_rows;

-- 4. Which registered models still have no measured score?
SELECT m.model_project_id, m.model_version_id, m.pipeline_run_ref
FROM model_submissions m
WHERE NOT EXISTS (
  SELECT 1 FROM evaluation_results r
  WHERE r.model_project_id = m.model_project_id AND r.model_version_id = m.model_version_id
)
ORDER BY m.model_project_id, m.model_version_id;


SELECT
  (SELECT COUNT(*) FROM data_deliveries) AS deliveries,
  (SELECT COUNT(*) FROM dataset_snapshots) AS snapshots,
  (SELECT COUNT(*) FROM split_assignments) AS splits,
  (SELECT COUNT(*) FROM model_submissions) AS submissions,
  (SELECT COUNT(*) FROM evaluation_results) AS scores;
