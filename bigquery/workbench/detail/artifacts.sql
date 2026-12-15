WITH inventory AS (
  SELECT event_id, entity_id, revision, latest_revision, model, environment, committed_at,
    JSON_VALUE(payload, '$.runId') AS run_id, payload_hash,
    COALESCE(JSON_QUERY_ARRAY(payload, '$.artifacts'), [JSON_QUERY(payload, '$.artifact')]) AS objects
  FROM `__CATALOG__.wb_canonical_v1`
  WHERE kind = 'artifact'
)
SELECT i.* EXCEPT(objects),
  JSON_VALUE(item, '$.kind') AS artifact_kind, JSON_VALUE(item, '$.path') AS relative_path,
  JSON_VALUE(item, '$.uri') AS object_uri, JSON_VALUE(item, '$.generation') AS generation,
  JSON_VALUE(item, '$.sha256') AS sha256, SAFE_CAST(JSON_VALUE(item, '$.size') AS INT64) AS size_bytes,
  JSON_VALUE(item, '$.contentType') AS content_type
FROM inventory i CROSS JOIN UNNEST(i.objects) item
WHERE item IS NOT NULL
