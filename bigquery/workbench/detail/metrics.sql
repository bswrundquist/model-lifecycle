-- The structured receipt keeps nullable measurements intact. Expand by metric
-- name and producer, preserving threshold and implementation evidence in payload.
WITH observations AS (
  SELECT event_id, entity_id, revision, latest_revision, model, environment, committed_at,
    JSON_VALUE(payload, '$.runId') AS run_id,
    JSON_VALUE(payload, '$.basis.id') AS basis_id,
    SAFE_CAST(JSON_VALUE(payload, '$.basis.rows') AS INT64) AS scored_rows,
    JSON_VALUE(payload, '$.basis.metricImplementation.metricsSha256') AS implementation_digest,
    source, SAFE.PARSE_JSON(JSON_QUERY(payload, '$.metrics'), wide_number_mode=>'round') AS candidate,
    SAFE.PARSE_JSON(JSON_QUERY(payload, '$.internal'), wide_number_mode=>'round') AS internal,
    SAFE.PARSE_JSON(JSON_QUERY(payload, '$.dummy'), wide_number_mode=>'round') AS dummy,
    payload_hash, payload
  FROM `__CATALOG__.wb_canonical_v1`, UNNEST(['candidate','pipeline_internal','dummy']) AS source
  WHERE kind = 'metric'
),
scalars AS (
  SELECT * EXCEPT (candidate,internal,dummy),
    CASE source WHEN 'candidate' THEN candidate WHEN 'dummy' THEN dummy ELSE internal END AS measures
  FROM observations
)
SELECT s.* EXCEPT(measures), metric,
  SAFE_CAST(JSON_VALUE(s.measures[metric]) AS BIGNUMERIC) AS score,
  JSON_VALUE(s.measures[metric]) AS score_text
FROM scalars s CROSS JOIN UNNEST(JSON_KEYS(s.measures,1)) metric
