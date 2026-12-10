-- Set the project, location, and default dataset in bq or the SQL editor.
-- Re-running creates missing tables. Test schema changes in a scratch dataset first.
-- One completed delivery per project and batch ID.
CREATE TABLE IF NOT EXISTS data_deliveries (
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
CREATE TABLE IF NOT EXISTS dataset_snapshots (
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
CREATE TABLE IF NOT EXISTS split_assignments (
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
CREATE TABLE IF NOT EXISTS model_submissions (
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
CREATE TABLE IF NOT EXISTS evaluation_results (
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
