"""Check that corrupted output cannot produce a successful deployment receipt."""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "data"))
from worker import predictions, verify_rows


def test_replay_readback_detects_changed_keys_values_and_release():
    row = {
        "patient_id": "SYN-1",
        "prediction_date": "2026-10-29",
        "risk_score": -1.5,
        "model_version": "centroid-a",
        "horizon_days": 60,
        "snapshot_sha256": "original",
        "image_digest": "sha256:abc",
        "execution_id": "first-run",
    }
    assert verify_rows([row], [row]) == verify_rows(
        [{**row, "execution_id": "replay"}], [row]
    )
    for stored in (
        [],
        [row, row],
        [{**row, "patient_id": "SYN-2"}],
        [{**row, "risk_score": -1.51}],
        [{**row, "snapshot_sha256": "different"}],
    ):
        with pytest.raises(ValueError, match="BigQuery"):
            verify_rows([row], stored)


def test_future_features_and_duplicate_patient_days_are_rejected():
    release = {
        "predictionDate": "2026-10-29",
        "modelVersion": "centroid-a",
        "image": "dev@sha256:abc",
        "snapshot": {"sha256": "original"},
        "expected": 1,
    }
    row = {
        "patient_id": "SYN-1",
        "prediction_date": "2026-10-29",
        "feature_cutoff_date": "2026-10-28",
    }
    for rows in ([{**row, "feature_cutoff_date": "2026-10-29"}], [row, row]):
        with pytest.raises(ValueError, match="patient-day"):
            predictions(release, {"rows": rows}, lambda _: 1.0, "test")
