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
