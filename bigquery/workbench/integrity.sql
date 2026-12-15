-- Partitioning alone cannot deduplicate delayed or conflicting replays.
-- Verify both the hashed envelope and all duplicated fields used for access and clustering.
WITH checked AS (
  SELECT r.*,
    JSON_VALUE(event_json, '$.committedAt') AS committed_iso,
    JSON_VALUE(event_json, '$.actor') AS actor,
    JSON_VALUE(event_json, '$.action') AS action,
    JSON_QUERY(event_json, '$.value') AS payload,
    COALESCE(
      LOWER(TO_HEX(SHA256(event_json))) = payload_hash
      AND JSON_VALUE(event_json, '$.schemaVersion') = '1'
      AND JSON_VALUE(event_json, '$.eventId') = event_id
      AND JSON_VALUE(event_json, '$.kind') = kind
      AND JSON_VALUE(event_json, '$.id') = entity_id
      AND JSON_VALUE(event_json, '$.revision') = CAST(revision AS STRING)
      AND revision > 0
      AND (JSON_VALUE(event_json, '$.model') IS NOT DISTINCT FROM model)
      AND (JSON_VALUE(event_json, '$.environment') IS NOT DISTINCT FROM environment)
      AND SAFE_CAST(JSON_VALUE(event_json, '$.committedAt') AS TIMESTAMP) = committed_at,
      FALSE
    ) AS verified
  FROM `__CATALOG__.wb_raw_v1` r
),
grouped AS (
  SELECT *,
    LOGICAL_AND(verified) OVER (PARTITION BY event_id) AS valid,
    COUNT(DISTINCT payload_hash) OVER (PARTITION BY event_id) AS variants,
    COUNT(DISTINCT event_id) OVER (PARTITION BY kind,entity_id,revision) AS revision_events,
    MAX(revision) OVER (PARTITION BY kind,entity_id) AS latest_revision,
    ROW_NUMBER() OVER (PARTITION BY event_id ORDER BY payload_hash) AS duplicate_number
  FROM checked
)
SELECT * EXCEPT(verified,valid,variants,revision_events),
  CASE
    WHEN NOT valid THEN 'invalid envelope'
    WHEN variants <> 1 THEN 'conflicting event payloads'
    WHEN revision_events <> 1 THEN 'conflicting entity revision'
    ELSE NULL
  END AS quarantine_reason
FROM grouped
