-- Every committed revision of this record class. For the latest known state filter
-- on revision = latest_revision. Use the original payload for exact evidence.
SELECT event_id, entity_id, revision, latest_revision, model, environment, committed_at, actor, action,
  __COLUMNS__,
  payload_hash, payload
FROM `__CATALOG__.wb_canonical_v1`
WHERE kind = '__KIND__'
