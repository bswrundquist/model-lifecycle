# /// script
# requires-python = ">=3.11"
# dependencies = ["polars==1.27.1", "google-cloud-storage==3.1.0"]
# ///
"""Publish the longer all-cause Dev targets on a shared weekly prediction cohort."""

import argparse
import json
from datetime import date
from pathlib import Path

import polars as pl
from cohort import synthetic
from manage import build_release, ingest, publish_inputs, save_output
from objects import GcsStore
from routing import resolve

HERE = Path(__file__).resolve().parent


def publish(*, horizon: int, stage: str = "dev") -> None:
    through = date(2026, 11, 30)
    frame = synthetic(
        start=date(2026, 1, 1),
        end=date(2026, 10, 31),
        patients=512,
        labels_through=through,
        horizon=horizon,
    ).filter(pl.col("prediction_date").dt.weekday() == 4)
    binding = resolve(stage=stage)
    root = f"gs://{binding['dataBucket']}/hospitalization-{horizon}d"
    store = GcsStore.open(root=root, project=binding["project"])
    policy = json.loads((HERE / "holdout-v1.json").read_bytes())
    policy.update(
        prediction_horizon_days=horizon,
        windows={
            "training": ["2026-01-01", "2026-01-31"],
            "validation": ["2026-05-05", "2026-05-15"],
            "held_out_evaluation": ["2026-08-20", "2026-09-01"],
        },
    )
    snapshot = ingest(
        store=store,
        frame=frame,
        inputs=[],
        through=through,
        parent=None,
        correct=False,
        horizon=horizon,
    )
    receipt = build_release(store=store, dataset_ref=snapshot, policy=policy)
    inputs = publish_inputs(store=store, receipt=receipt, strategy="patient_time")
    standalone = binding["revision"].startswith(f"{stage}-standalone-")
    receipts = HERE.parent / "public/datasets"
    if standalone:
        receipts = receipts / stage
    elif stage != "dev":
        receipts = receipts / f"shared-{stage}"
    receipts.mkdir(exist_ok=True)
    input_folder = (
        HERE / "registered" if not standalone and stage == "dev" else receipts
    )
    save_output(input_folder / f"model-inputs-{horizon}d.json", inputs)
    save_output(receipts / f"patient-observations-{horizon}d.json", receipt)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("horizon", type=int, choices=(60, 90))
    parser.add_argument("--stage", choices=("dev", "qa", "prod"), default="dev")
    args = parser.parse_args()
    publish(horizon=args.horizon, stage=args.stage)
