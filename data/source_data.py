# /// script
# requires-python = ">=3.11"
# dependencies = ["polars==1.27.1"]
# ///
"""Inventory local monthly Parquet and the published snapshot receipts shipped with the app."""

import argparse
import json
import re
from pathlib import Path

import polars as pl
from monthly_encounters import ENVIRONMENTS, ROOT, parse_month
from registration import pin

RECEIPTS = Path(__file__).resolve().parents[1] / "public" / "datasets"
VISIT = ["patient_id", "encounter_id"]
PATIENT = "Synthetic patient ID, stable across months and environments."
ENCOUNTER = "Visit ID. With patient_id, it joins to encounters."
# What each monthly file holds. The catalog adds types, null counts and an example from the data.
TABLES: dict[str, dict] = {
    "patients": {
        "grain": "One row per patient on the monthly roster, including patients without a visit.",
        "key": ["patient_id"],
        "joins": [],
        "columns": {
            "patient_id": PATIENT,
            "age_years": "Age in whole years.",
            "chronic_conditions": "Number of recorded chronic conditions, 0–5.",
            "preferred_language": "Language code: en, es or fr. Null when not recorded.",
        },
    },
    "encounters": {
        "grain": "One row per visit.",
        "key": ["encounter_id"],
        "joins": [{"table": "patients", "on": ["patient_id"]}],
        "issues": "One visit per month has no facility_id.",
        "columns": {
            "patient_id": PATIENT,
            "encounter_id": "Visit ID, unique within the month. Treat it as an opaque string.",
            "encounter_type": "outpatient, emergency or inpatient.",
            "started_at": "Visit start. Local time without a time zone.",
            "ended_at": "Visit end. Local time without a time zone.",
            "facility_id": "Facility code, FAC-1 to FAC-14.",
        },
    },
    "diagnoses": {
        "grain": "One row per coded diagnosis. Most visits have one, some have two and some have none.",
        "key": ["diagnosis_id"],
        "joins": [{"table": "encounters", "on": VISIT}],
        "columns": {
            "patient_id": PATIENT,
            "encounter_id": ENCOUNTER,
            "position": "1 for the primary diagnosis, 2 for a secondary diagnosis.",
            "diagnosis_code": "ICD-10-CM code, such as I10 (hypertension) or E11.9 (type 2 diabetes).",
            "diagnosis_id": "Diagnosis ID: encounter_id/dx/position.",
        },
    },
    "labs": {
        "grain": "One row per test result. Some visits have a sodium and a hemoglobin test.",
        "key": ["lab_id"],
        "joins": [{"table": "encounters", "on": VISIT}],
        "issues": "Each month has one duplicated lab row, one final result with no value and one negative value.",
        "columns": {
            "patient_id": PATIENT,
            "encounter_id": ENCOUNTER,
            "test_name": "sodium or hemoglobin.",
            "result_value": "Result in the row's unit. Null while the test is pending.",
            "unit": "mmol/L for sodium, g/dL for hemoglobin.",
            "specimen_at": "Specimen collection time, 5 minutes after the visit starts.",
            "lab_id": "Lab ID: encounter_id/lab/test_name.",
            "status": "final or pending. A pending test has no result yet.",
        },
    },
    "medication_orders": {
        "grain": "One row per medication order.",
        "key": ["order_id"],
        "joins": [{"table": "encounters", "on": VISIT}],
        "columns": {
            "patient_id": PATIENT,
            "encounter_id": ENCOUNTER,
            "ordered_at": "Order time, 12 minutes after the visit starts.",
            "order_id": "Order ID: encounter_id/rx/1.",
            "medication": "Generic drug name: amlodipine, metformin, atorvastatin or acetaminophen.",
        },
    },
}


def friendly_type(dtype: pl.DataType) -> str:
    if dtype == pl.String:
        return "text"
    if dtype.is_integer():
        return "whole number"
    if dtype.is_float():
        return "decimal"
    if dtype == pl.Date:
        return "date"
    if isinstance(dtype, pl.Datetime):
        return "date and time" + (f" ({dtype.time_zone})" if dtype.time_zone else "")
    if dtype == pl.Boolean:
        return "true or false"
    return str(dtype)


def short_type(dtype: pl.DataType) -> str:
    """Polars type name, with datetimes shortened to Datetime(us) or Datetime(us, UTC)."""
    if isinstance(dtype, pl.Datetime):
        zone = f", {dtype.time_zone}" if dtype.time_zone else ""
        return f"Datetime({dtype.time_unit}{zone})"
    return str(dtype)


def describe_columns(frame: pl.DataFrame, table: str) -> list[dict]:
    """Type, null count and a typical value for each column of one monthly file."""
    docs = TABLES.get(table, {}).get("columns", {})
    columns = []
    for name, dtype in frame.schema.items():
        values = frame[name].drop_nulls()
        if values.is_empty():
            example = None
        elif dtype.is_numeric():
            example = values.median()
            example = round(example, 4) if dtype.is_float() else int(example)
        else:
            # The most common value, ties broken by sort order, so seeded defects are not the example.
            example = (
                values.value_counts(sort=True, name="n")
                .sort(["n", name], descending=[True, False])
                .item(0, name)
            )
        columns.append(
            {
                "name": name,
                "type": short_type(dtype),
                "kind": friendly_type(dtype),
                "description": docs.get(name, ""),
                "nulls": frame[name].null_count(),
                "example": None if example is None else str(example),
            }
        )
    return columns


def monthly_catalog(root: Path, environment: str, month: str | None) -> dict:
    partitions = {}
    availability: dict[str, list[str]] = {}
    for folder in sorted(root.glob(f"month=*/{environment}")):
        period = folder.parent.name.removeprefix("month=")
        if not folder.is_dir() or not re.fullmatch(r"[0-9]{4}-(0[1-9]|1[0-2])", period):
            continue
        for path in sorted(folder.glob("*.parquet")):
            if (
                path.is_symlink()
                or not path.is_file()
                or not re.fullmatch(r"[\w-]+", path.stem, re.ASCII)
            ):
                continue
            partitions[period] = folder
            availability.setdefault(path.stem, []).append(period)

    if month and month not in partitions:
        raise KeyError(month)
    selected = month or next(iter(reversed(partitions)), None)
    files = []
    kinds = {}
    for name, periods in availability.items():
        table = TABLES.get(name, {})
        item = {
            "name": name,
            "months": periods,
            "rows": None,
            "patients": None,
            "grain": table.get("grain"),
            "key": table.get("key", []),
            "joins": table.get("joins", []),
            "issues": table.get("issues"),
        }
        if selected in periods:
            # Monthly files are small: read once for counts, column profiles and encounter types.
            frame = pl.read_parquet(
                partitions[selected] / f"{name}.parquet", hive_partitioning=False
            )
            item["columns"] = describe_columns(frame, name)
            item["rows"] = frame.height
            if "patient_id" in frame.columns:
                item["patients"] = frame["patient_id"].n_unique()
            if name == "encounters" and "encounter_type" in frame.columns:
                kinds = dict(
                    frame.group_by("encounter_type").len().sort("encounter_type").iter_rows()
                )
        files.append(item)
    return {
        "months": list(partitions),
        "month": selected,
        "files": files,
        "encounterTypes": kinds,
    }


def is_dev_training_receipt(
    *, receipt: dict, url: str, configured: dict | None
) -> bool:
    if not configured or configured["url"] != url:
        return False
    try:
        return (
            pin(ref=receipt["registration"]) == pin(ref=configured["receipt"])
            and pin(ref=receipt["dataset"]) == pin(ref=configured["dataset"])
            and any(
                split["method"] == "patient_time"
                and pin(ref=split["manifest"]) == pin(ref=configured["assignment"])
                for split in receipt["assignments"]
            )
        )
    except (KeyError, TypeError, ValueError):
        return False


def published_snapshots() -> list[dict]:
    sources = []
    registry = json.loads(
        (RECEIPTS.parents[1] / "infra/stage-bindings.json").read_bytes()
    )
    bindings_by_bucket = {
        binding["dataBucket"]: binding
        for binding in [
            *registry.get("archive", {}).values(),
            *registry["bindings"].values(),
        ]
    }
    active_dev = registry["bindings"][registry["active"]["dev"]]
    for path in sorted(
        [
            *RECEIPTS.rglob("patient-observations*.json"),
            *RECEIPTS.glob("*/projects/*/registration.json"),
        ]
    ):
        receipt = json.loads(path.read_text())
        snapshot = receipt.get("snapshot", {}) if isinstance(receipt, dict) else {}
        if not isinstance(snapshot, dict) or not snapshot.get("root", "").startswith(
            "gs://"
        ):
            continue
        profile = snapshot["profile"]
        binding = bindings_by_bucket.get(snapshot["root"].split("/")[2], {})
        shared = binding.get("revision", "").startswith(f"{binding.get('stage')}-shared-")
        relative_path = path.relative_to(RECEIPTS).as_posix()
        sources.append(
            {
                "name": (snapshot.get("dataset_name") or snapshot["project"])
                if path.name == "registration.json"
                else path.stem,
                "receipt": relative_path,
                "root": snapshot["root"],
                "start": profile["start"],
                "end": profile["end"],
                "rows": profile["rows"],
                "patients": profile.get("patients"),
                "objects": len(snapshot["objects"]),
                "grain": snapshot["grain"],
                "target": snapshot["target"],
                "horizon": snapshot["prediction_horizon_days"],
                "owner": binding.get("project", "Unknown owner"),
                "shared": shared,
                "environment": binding.get("stage"),
                "activeDevInput": binding.get("stage") == "dev"
                and active_dev["stage"] == "dev"
                and is_dev_training_receipt(
                    receipt=receipt,
                    url="/datasets/" + relative_path,
                    configured=active_dev["horizons"].get(snapshot.get("project")),
                ),
            }
        )
    return sources


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("environment", choices=ENVIRONMENTS)
    parser.add_argument("--month", type=parse_month)
    args = parser.parse_args()
    try:
        result = monthly_catalog(
            ROOT, args.environment, args.month.strftime("%Y-%m") if args.month else None
        )
    except KeyError:
        parser.exit(3, "Unknown source month.")
    print(json.dumps({**result, "published": published_snapshots()}))
