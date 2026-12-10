import hashlib
import subprocess
import sys
from datetime import date
from pathlib import Path

import polars as pl
import pytest
from monthly_encounters import audit_tables, encounter_tables

SCRIPT = Path(__file__).with_name("monthly_encounters.py")


def fingerprints(root: Path) -> dict[Path, tuple[int, str]]:
    return {
        p.relative_to(root): (
            p.stat().st_mtime_ns,
            hashlib.sha256(p.read_bytes()).hexdigest(),
        )
        for p in root.rglob("*.parquet")
    }


def test_year_and_append_through_cli(tmp_path):
    def run(*args, check=True):
        return subprocess.run(
            [sys.executable, str(SCRIPT), "--root", str(tmp_path), *args],
            capture_output=True,
            text=True,
            check=check,
        )

    run("init")
    initial = fingerprints(tmp_path)
    assert len(initial) == 12 * 3 * 5
    assert run("append", "2027-01", check=False).returncode == 1
    run("append", "2026-12")
    appended = fingerprints(tmp_path)
    assert len(appended) == 13 * 3 * 5
    assert all(appended[path] == original for path, original in initial.items())
    run("append", "2026-12")
    assert fingerprints(tmp_path) == appended
    assert "13 months checked" in run("check").stdout

    def ids(month, table):
        path = tmp_path / f"month={month}/dev/{table}.parquet"
        return set(
            pl.scan_parquet(path).select("patient_id").unique().collect().to_series()
        )

    last_patients = ids("2026-11", "patients")
    new_patients = ids("2026-12", "patients")
    assert last_patients < new_patients
    assert ids("2026-12", "encounters") & ids("2026-11", "encounters")
    assert ids("2026-12", "labs") < ids("2026-12", "encounters") < new_patients
    assert ids("2026-12", "medication_orders") < ids("2026-12", "encounters")

    (tmp_path / "month=2026-12/qa/labs.parquet").write_bytes(b"truncated")
    assert "differs from Dev" in run("check", check=False).stderr


def test_wrong_patient_on_valid_encounter_is_detected():
    month = date(2026, 11, 1)
    tables = encounter_tables(month)
    labs = tables["labs"]
    another_patient = tables["patients"].filter(
        pl.col("patient_id") != labs["patient_id"][0]
    )[0, "patient_id"]
    tables["labs"] = labs.with_columns(
        patient_id=pl.when(pl.int_range(pl.len()) == 0)
        .then(pl.lit(another_patient))
        .otherwise(pl.col("patient_id"))
    )
    with pytest.raises(ValueError, match="labs has a missing or mismatched"):
        audit_tables(tables, month)
