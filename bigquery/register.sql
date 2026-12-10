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
