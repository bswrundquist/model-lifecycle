SELECT event_id, entity_id, revision, latest_revision, model, environment, committed_at,
  JSON_VALUE(payload, '$.runId') AS run_id, JSON_VALUE(payload, '$.policy.metric') AS metric,
  JSON_VALUE(payload, '$.policy.direction') AS direction, JSON_VALUE(comparator, '$.basisId') AS basis_id,
  JSON_VALUE(comparator, '$.kind') AS comparator_kind, JSON_VALUE(comparator, '$.baselineId') AS baseline_id,
  SAFE_CAST(JSON_VALUE(comparator, '$.candidate') AS BIGNUMERIC) AS candidate_score,
  SAFE_CAST(JSON_VALUE(comparator, '$.baseline') AS BIGNUMERIC) AS baseline_score,
  SAFE_CAST(JSON_VALUE(comparator, '$.rawDelta') AS BIGNUMERIC) AS raw_delta,
  SAFE_CAST(JSON_VALUE(comparator, '$.improvement') AS BIGNUMERIC) AS improvement,
  SAFE_CAST(JSON_VALUE(comparator, '$.relative') AS BIGNUMERIC) AS relative_improvement,
  SAFE_CAST(JSON_VALUE(comparator, '$.comparable') AS BOOL) AS comparable,
  JSON_VALUE(comparator, '$.outcome') AS outcome, payload_hash
FROM `__CATALOG__.wb_canonical_v1` CROSS JOIN UNNEST(JSON_QUERY_ARRAY(payload, '$.comparisons')) comparator
WHERE kind = 'comparison'
