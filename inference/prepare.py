# /// script
# requires-python = ">=3.11"
# dependencies = ["polars==1.27.1","google-cloud-storage==3.1.0","google-cloud-bigquery==3.38.0"]
# ///
"""Prepare a feature-only Dev snapshot and a dedicated BigQuery destination."""

import argparse
import json
import re
import sys
from pathlib import Path

import polars as pl
from google.cloud import bigquery

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "data"))
from cohort import FEATURES, KEY, read_parquet
from objects import GcsStore, document, sha
from routing import resolve

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument(
    "--image", required=True, help="Artifact Registry image with @sha256 digest"
)
parser.add_argument(
    "--replay", required=True, type=Path, help="Independent verify_roundtrip.py output"
)
args = parser.parse_args()
reference = json.loads((ROOT / "infra/migration/measurement-60d.json").read_bytes())
binding = resolve(stage="dev", revision=reference["nomination"]["binding"])
project, region = binding["project"], binding["region"]
if not re.fullmatch(
    re.escape(f"{region}-docker.pkg.dev/{project}/dev/ml-dev-inference@sha256:")
    + "[a-f0-9]{64}",
    args.image,
):
    raise ValueError("Expected an immutable Dev scorer image")
replay = json.loads(args.replay.read_bytes())
proof = reference["measurement"]["proof"]
if (
    replay["run"] != proof["run"]
    or replay["bundle"] != proof["artifact"]
    or replay["measurement"] != proof["report"]
):
    raise ValueError("Replay does not match the Dev reference release")

family = "hospitalization-60d"
source = GcsStore.open(root=f"gs://{binding['dataBucket']}/{family}", project=project)
output = GcsStore.open(
    root=f"gs://{binding['artifactBucket']}/inference/{family}", project=project
)
dataset = binding["horizons"][family]["dataset"]
manifest = json.loads(source.get(dataset))
latest = max(manifest["objects"], key=lambda obj: obj["event_date"])
frame = (
    read_parquet(source.get(latest))
    .select(*KEY, "feature_cutoff_date", *FEATURES)
    .sort(KEY)
)
if (
    frame.height != latest["rows"]
    or not frame.height
    or not frame.select(KEY).is_unique().all()
    or any(frame.null_count().row(0))
    or frame.filter(pl.col("feature_cutoff_date") >= pl.col("prediction_date")).height
    or set(frame["prediction_date"].cast(pl.String)) != {latest["event_date"]}
    or any(frame.schema[f] != pl.Int32 for f in FEATURES)
):
    raise ValueError(
        "Published partition does not meet the patient-day feature contract"
    )
rows = json.loads(frame.write_json())
payload = document({"dataset": dataset, "partition": latest, "rows": rows})
pin = output.put(f"snapshots/{sha(payload)}.json", payload)
release_key = sha(document([args.image, replay["bundle"], pin]))
table_id = f"{project}.{binding['dataset']}.predictions_60d_{release_key[:24]}"
schema = [
    bigquery.SchemaField(k, t, mode="REQUIRED")
    for k, t in (
        ("patient_id", "STRING"),
        ("prediction_date", "DATE"),
        ("risk_score", "FLOAT64"),
        ("model_version", "STRING"),
        ("horizon_days", "INT64"),
        ("snapshot_sha256", "STRING"),
        ("image_digest", "STRING"),
        ("execution_id", "STRING"),
    )
]
table = bigquery.Table(table_id, schema=schema)
table.description = (
    "Synthetic 60-day Dev predictions for one immutable release and scoring snapshot."
)
table.labels = {"environment": "dev", "model": "hospitalization-60d"}
bigquery.Client(project=project, location=region).create_table(table, exists_ok=True)
release = {
    "project": project,
    "region": region,
    "binding": binding["revision"],
    "job": "ml-dev-inference-60d",
    "modelVersion": reference["measurement"]["modelVersion"],
    "image": args.image,
    "bundle": replay["bundle"],
    "snapshot": pin,
    "canary": replay["first_prediction"],
    "table": table_id,
    "expected": frame.height,
    "predictionDate": latest["event_date"],
    "receiptRoot": output.root + "/receipts/" + release_key,
}
(ROOT / "inference/release.json").write_bytes(document(release))
print(f"Prepared {frame.height} rows for {latest['event_date']} -> {table_id}")
