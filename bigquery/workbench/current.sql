-- A quarantined highest revision does not resurrect an earlier state.
SELECT * FROM `__CATALOG__.wb_canonical_v1`
WHERE revision = latest_revision
