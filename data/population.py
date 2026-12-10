"""Canonical patient-day population used by the built-in scorer and relocation comparison."""

import hashlib
import json

import polars as pl


def population_digest(*, frame: pl.DataFrame, features: list[str], target: str) -> str:
    digest = hashlib.sha256()
    for patient, day, label, *values in (
        frame.sort(["patient_id", "prediction_date"])
        .select(["patient_id", "prediction_date", target, *features])
        .iter_rows()
    ):
        row = json.dumps(
            [patient, day.isoformat(), label, *values],
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        )
        digest.update((row + "\n").encode("utf-8"))
    return digest.hexdigest()
