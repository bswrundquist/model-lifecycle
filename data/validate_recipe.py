# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["polars==1.27.1", "google-cloud-storage==3.1.0", "xgboost==3.0.2", "catboost==1.2.8"]
# ///
"""Verify a child bundle and independently measure its pinned validation partition."""

import io
import json
import sys

import polars as pl
from objects import GcsStore, ObjectPin
from population import population_digest
from recipe_scoring import ObjectReader, load_bundle, score_auc
from routing import launch_route, same_pin, target_contract


def validation_rows(*, store: ObjectReader, manifest: dict) -> pl.DataFrame:
    parts = [ref for ref in manifest["objects"] if ref["split"] == "validation"]
    if not parts or any("/split=validation/" not in ref["uri"] for ref in parts):
        raise ValueError("Expected generation-pinned validation objects.")
    rows = pl.concat([pl.read_parquet(io.BytesIO(store.get(ref))) for ref in parts])
    audit = manifest["audit"]["counts"]["validation"]
    if (rows.height, rows["patient_id"].n_unique(), rows[manifest["target"]].sum()) != (
        audit["rows"],
        audit["patients"],
        audit["positives"],
    ):
        raise ValueError("Validation population differs from the registered audit.")
    return rows


def validate(*, receipt: dict, report: dict, source: ObjectPin) -> dict:
    request = receipt["request"]
    binding, stage = launch_route(receipt, revision=request["binding"], historical=True)
    project = request["project"]
    pins = receipt["pins"] if stage != "dev" else binding["horizons"][project]
    target, horizon = target_contract(project=project, inputs=pins)
    data = GcsStore.open(
        root=f"gs://{binding['dataBucket']}/{project}", project=binding["project"]
    )
    bundles = GcsStore.open(
        root=binding["root"].replace("{model}", project).rstrip("/"),
        project=binding["project"],
    )
    if pins != receipt["pins"] or json.loads(bundles.get(source)) != report:
        raise ValueError("The report or input differs from the reserved job.")
    manifest = json.loads(data.get(pins["input"]))
    lineage = {
        "dataset_version_id": request["dataset"],
        "split_version_id": request["split"],
        "target": receipt["target"],
        "prediction_horizon_days": receipt["horizon"],
    }
    if (
        not same_pin(manifest["dataset"], pins["dataset"])
        or not same_pin(manifest["assignment"], pins["assignment"])
        or (receipt["target"], receipt["horizon"]) != (target, horizon)
        or manifest["target"] != target
        or report["project_id"] != project
        or report.get("training_data") != lineage
        or report["runtime"]["framework"] != receipt["recipe"]["family"]
    ):
        raise ValueError(
            "The returned lineage or family differs from the launch receipt."
        )
    features = manifest["features"]
    rows = validation_rows(store=data, manifest=manifest)
    model, _, _, bundle = load_bundle(
        store=bundles,
        report=report,
        feature_schema={name: str(rows.schema[name]) for name in features},
    )
    if receipt["parameters"] and model.get("parameters") != receipt["parameters"]:
        raise ValueError("Fitted parameters differ from the reserved configuration.")
    return {
        "metric": "roc_auc",
        "scorer": "scoring-v1",
        "score": score_auc(model=model, rows=rows, target=manifest["target"]),
        "dataset": request["dataset"],
        "split": request["split"],
        "target": manifest["target"],
        "population": population_digest(
            frame=rows, features=features, target=manifest["target"]
        ),
        "rows": rows.height,
        "patients": rows["patient_id"].n_unique(),
        "positives": int(rows[manifest["target"]].sum()),
        "bundle": bundle,
    }


if __name__ == "__main__":
    inputs = json.loads(sys.argv[1]) if len(sys.argv) > 1 else json.load(sys.stdin)
    print(json.dumps(validate(**inputs), allow_nan=False))
