SELECT event_id, entity_id, revision, latest_revision, model, environment, committed_at,
  JSON_VALUE(payload, '$.runId') AS run_id, JSON_VALUE(payload, '$.basis.id') AS basis_id,
  JSON_VALUE(payload, '$.split.id') AS assignment_id, JSON_VALUE(payload, '$.split.strategy') AS split_strategy,
  JSON_VALUE(payload, '$.split.uri') AS assignment_uri, JSON_QUERY(payload, '$.split.policy') AS policy_json,
  JSON_VALUE(role_record, '$.name') AS split_role, JSON_VALUE(role_record, '$.meaning') AS meaning,
  SAFE_CAST(JSON_VALUE(role_record, '$.used') AS BOOL) AS used,
  SAFE_CAST(JSON_VALUE(role_record, '$.rows') AS INT64) AS row_count,
  SAFE_CAST(JSON_VALUE(role_record, '$.patients') AS INT64) AS patient_count,
  payload_hash
FROM `__CATALOG__.wb_canonical_v1` CROSS JOIN UNNEST(JSON_QUERY_ARRAY(payload, '$.split.roles')) role_record
WHERE kind = 'evaluation'
