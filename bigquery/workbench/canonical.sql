SELECT * EXCEPT(duplicate_number,quarantine_reason)
FROM `__CATALOG__.wb_integrity_v1`
WHERE quarantine_reason IS NULL AND duplicate_number = 1
