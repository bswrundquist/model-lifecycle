SELECT event_id,kind,entity_id,revision,model,environment,payload_hash,committed_at,quarantine_reason
FROM `__CATALOG__.wb_integrity_v1`
WHERE quarantine_reason IS NOT NULL
