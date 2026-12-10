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
