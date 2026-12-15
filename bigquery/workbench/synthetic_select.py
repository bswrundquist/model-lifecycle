#!/usr/bin/env python3
"""Emit a read-only synthetic BigQuery regression query. All rows are literals."""
import hashlib
import json
from schema import view_definitions


def raw(event_id, revision, run_id, *, tamper=False, kind="champion", payload=None):
    event = {
        "schemaVersion": 1, "eventId": event_id, "revision": revision,
        "kind": kind, "id": "model--dev", "model": "model", "environment": "dev",
        "actor": "synthetic", "action": "accept",
        "committedAt": f"2026-01-0{6-revision}T00:00:00.000Z",
        "value": payload or {"runId": run_id, "revision": revision, "generation": "18446744073709551615"},
    }
    exact = json.dumps(event, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(exact.encode()).hexdigest() if not tamper else "bad"
    return f"""SELECT '{event_id}' AS event_id, 'model--dev' AS entity_id, {revision} AS revision,
      '{kind}' AS kind, 'model' AS model, 'dev' AS environment,
      TIMESTAMP '{event["committedAt"]}' AS committed_at,
      '{digest}' AS payload_hash, '{exact}' AS event_json"""


def main():
    print("WITH wb_raw_v1 AS (")
    print("\nUNION ALL\n".join([
        raw("four", 4, "correct"),
        raw("one", 1, "old"),
        raw("four", 4, "correct"),
        raw("two", 2, "ok"), raw("two", 2, "conflict"),
        raw("three", 3, "bad", tamper=True),
        raw("inventory", 1, "correct", kind="artifact", payload={
            "runId": "correct", "artifacts": [{"kind":"card","generation":"18446744073709551615"}]}),
        raw("metrics", 1, "correct", kind="metric", payload={
            "runId": "correct", "metrics": {"roc_auc": 0.81, "precision": None},
            "internal": {"roc_auc": 0.78}, "dummy": {"roc_auc": 0.5}}),
        raw("comparison", 1, "correct", kind="comparison", payload={
            "runId": "correct", "comparisons": [{"kind": "champion", "improvement": 0.01}]}),
        raw("split", 1, "correct", kind="evaluation", payload={
            "runId": "correct", "split": {"roles": [{"name": role, "used": role != "calibration"}
                for role in ["train","tune","calibration","threshold","test"]]}}),
    ]))
    print(")")
    for name, sql in view_definitions():
        if name in {"wb_integrity_v1", "wb_canonical_v1", "wb_current_v1", "wb_conflicts_v1", "wb_champions_v1",
                    "wb_metrics_v1", "wb_artifacts_v1", "wb_baselines_v1", "wb_splits_v1"}:
            print(f", {name} AS (\n{sql.replace('__CATALOG__.', '')}\n)")
    print("""SELECT IF(
        (SELECT COUNT(*) FROM wb_canonical_v1) = 6
        AND (SELECT COUNT(*) FROM wb_conflicts_v1) = 3
        AND (SELECT COUNT(*) FROM wb_current_v1) = 5
        AND (SELECT run_id FROM wb_champions_v1 WHERE revision=latest_revision) = 'correct'
        AND (SELECT JSON_VALUE(payload, '$.generation') FROM wb_current_v1 WHERE kind='champion') = '18446744073709551615'
        AND (SELECT generation FROM wb_artifacts_v1 WHERE artifact_kind='card') = '18446744073709551615'
        AND (SELECT COUNT(*) FROM wb_splits_v1 WHERE used) = 4
        AND (SELECT COUNT(*) FROM wb_metrics_v1) = 4
        AND (SELECT score FROM wb_metrics_v1 WHERE metric='precision') IS NULL
        AND (SELECT score FROM wb_metrics_v1 WHERE metric='roc_auc' AND source='candidate') = 0.81
        AND (SELECT improvement FROM wb_baselines_v1 WHERE comparator_kind='champion') = 0.01,
        'PASS', ERROR('Canonical lifecycle catalog invariants failed.')) AS synthetic_catalog_check""")


if __name__ == "__main__":
    main()
