"""Test-only GCP publisher for synthetic Dev encounter feeds and a row-free report.

No path to existing deliveries is accepted. Publish the report last so interrupted
runs can never advertise missing files. Matching generation-pinned GCS writes can
be verified and reused by a retry.
"""
import argparse
import hashlib
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from feed_monitoring import DRIFT_PSI, QUALITY_TOLERANCE, VOLUME_TOLERANCE, WATCH_PSI, monitor
from monthly_encounters import FIRST_MONTH, KEYS, audit_tables, encounter_tables, month_name, next_month, parse_month


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def generate(root, through, publish):
    month = FIRST_MONTH
    months = []
    while month <= through:
        key = month_name(month).removeprefix("month=")
        directory = root / ("month=" + key) / "dev"
        directory.mkdir(parents=True)
        tables = encounter_tables(month)
        audit_tables(tables, month)
        files = {}
        for table, frame in tables.items():
            buf = io.BytesIO()
            frame.write_parquet(buf)
            raw = buf.getvalue()
            name = table + ".parquet"
            (directory / name).write_bytes(raw)
            files[table] = {**publish("month=" + key + "/" + name, raw), "rows": frame.height}
        visits = tables["encounters"]["encounter_type"]
        mix = {kind: int((visits == kind).sum()) for kind in ["outpatient", "emergency", "inpatient"]}
        assert sum(mix.values()) == len(visits)
        months.append({"month": key, "files": files, "visits": mix})
        month = next_month(month)
    report = monitor(root, "dev")
    for i, row in enumerate(months):
        volume, quality = report["volume"][i], report["quality"][i]
        assert volume["month"] == quality["month"] == row["month"]
        assert all(volume["rows"][k] == row["files"][k]["rows"] for k in KEYS)
        row.update(
            activePatients=volume["activePatients"],
            checks={item["key"]: {"count": item["count"], "rows": item["rows"]} for item in quality["checks"]},
            psi={signal["key"]: signal["values"][i]["psi"] for signal in report["signals"]},
        )
    return {
        "schemaVersion": 1, "kind": "monthly-encounters", "environment": "dev", "sensitivity": "synthetic",
        "publisher": "Synthetic test publisher", "reference": months[0]["month"],
        "limits": {"watch": WATCH_PSI, "drift": DRIFT_PSI, "quality": QUALITY_TOLERANCE, "volume": VOLUME_TOLERANCE},
        "months": months,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--through", default="2026-11")
    parser.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    through = parse_month(args.through)
    if through < FIRST_MONTH or through.year > 2029:
        parser.error("Use a calendar month from 2025-12 through 2029-12.")
    target = json.loads(Path("destination.json").read_text())
    if target["environment"] != "dev" or not target["synthetic"]:
        parser.error("Only a test-owned synthetic Dev destination is supported.")
    prefix = target["prefix"].rstrip("/") + "/synthetic/dev/encounters-v1/"
    if args.publish:
        from google.api_core.exceptions import PreconditionFailed
        from google.cloud import storage
        bucket = storage.Client().bucket(target["bucket"])

    def put(path, raw):
        pin = {"sha256": digest(raw), "size": len(raw)}
        if not args.publish:
            return pin
        ref = bucket.blob(prefix + path)
        mime = "application/json" if path.endswith(".json") else "application/vnd.apache.parquet"
        try:
            ref.upload_from_string(raw, content_type=mime, if_generation_match=0)
        except PreconditionFailed:
            ref.reload()
            if ref.size != len(raw) or digest(ref.download_as_bytes(if_generation_match=ref.generation)) != pin["sha256"]:
                raise ValueError("Immutable object conflict for " + path) from None
        return {**pin, "generation": str(ref.generation)}

    with TemporaryDirectory() as tmp:
        report = generate(Path(tmp), through, put)
    payload = json.dumps(report, separators=(",", ":"), allow_nan=False, sort_keys=True).encode()
    file = "through-" + month_name(through).removeprefix("month=") + ".json"
    pin = put(file, payload)
    print(json.dumps({"file": file, "months": len(report["months"]), "feeds": len(KEYS), "published": args.publish, **pin}))


if __name__ == "__main__":
    main()
