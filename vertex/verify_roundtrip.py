# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["kfp==2.14.6", "polars==1.27.1", "google-cloud-storage==3.1.0"]
# ///
"""Replay a measured Dev centroid from its Vertex run, GCS bundle and held-out inputs."""

import argparse
import json
import math
import re
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

import google.auth
import polars as pl
from compile_smoke import APP, fit_sample_model
from google.auth.transport.requests import AuthorizedSession

sys.path.insert(0, str(APP / "data"))
from cohort import read_parquet
from objects import GcsStore
from population import population_digest
from routing import resolve
from recipe_scoring import roc_auc


class ReplayMismatch(ValueError):
    pass


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ReplayMismatch(message)


def verify_refit(*, lineage: dict, report: dict, training_audit: dict) -> None:
    training_data = {key: value for key, value in lineage.items() if key not in {"project_id", "training_metrics"}}
    require(
        lineage.get("project_id") == report["project_id"] and training_data == report["training_data"],
        "Refitted model has different training lineage",
    )
    require(
        lineage.get("training_metrics") == {key: training_audit[key] for key in ("rows", "positives")},
        "Refitted training counts differ from the published audit",
    )


def verify(record: dict) -> dict:
    nomination = record["nomination"]
    binding = resolve(stage="dev", revision=nomination["binding"], historical=True)
    project = record["binding"]["modelProject"]
    refs = binding["horizons"][project]
    region = binding["region"]
    parent = f"projects/{binding['number']}/locations/{region}/pipelineJobs/"
    run = nomination["run"]
    require(
        re.fullmatch(re.escape(parent) + r"[\w-]+", run) is not None,
        "Unexpected Vertex run",
    )
    credentials, _ = google.auth.default(
        scopes=["https://www.googleapis.com/auth/cloud-platform"]
    )
    with AuthorizedSession(credentials) as session:
        response = session.get(
            f"https://{region}-aiplatform.googleapis.com/v1/{run}", timeout=30
        )
        response.raise_for_status()
        job = response.json()
    require(
        job["state"] == "PIPELINE_STATE_SUCCEEDED", "Training pipeline did not succeed"
    )
    root = binding["root"].replace("{model}", project).rstrip("/")
    config = job["runtimeConfig"]
    require(
        config["gcsOutputDirectory"].rstrip("/") == root,
        "Unexpected run output location",
    )
    require(
        config["parameterValues"]["inputs_manifest"] == refs["input"],
        "Training input changed",
    )
    tasks = {task["taskName"]: task for task in job["jobDetail"]["taskDetails"]}
    train, publish = tasks["fit-sample-model"], tasks["publish-challenger"]
    require(
        train["state"] == publish["state"] == "SUCCEEDED",
        "Training or publication did not run",
    )
    (output,) = publish["outputs"]["challenger"]["artifacts"]
    require(
        output["uri"] == nomination["uri"]
        and output["metadata"]["sha256"] == nomination["sha256"],
        "Nomination differs from the Vertex output",
    )

    bundle = GcsStore.open(root=root, project=binding["project"])
    report = json.loads(bundle.get(nomination))
    require(
        report["pipeline_run_ref"] == run and report["project_id"] == project,
        "Wrong nomination",
    )
    measured = record["measurement"]
    proof = measured["proof"]
    results = GcsStore.open(
        root=f"gs://{binding['artifactBucket']}/evaluations/{project}",
        project=binding["project"],
    )
    stored = json.loads(results.get(proof["report"]))
    expected = {**measured, "proof": {k: v for k, v in proof.items() if k != "report"}}
    require(
        stored == expected and proof["run"] == run,
        "Measurement differs from the stored report",
    )
    manifest = proof["artifact"]
    version = "centroid-" + manifest["sha256"]
    require(
        version == report["model_version_id"] == measured["modelVersion"],
        "Wrong model version",
    )
    artifacts = report["artifacts"]
    require(
        (manifest["uri"], manifest["generation"])
        == (artifacts["manifest_uri"], artifacts["manifest_generation"]),
        "Wrong bundle manifest",
    )
    pins = json.loads(bundle.get(manifest))["objects"]
    require(pins == proof["objects"], "Measurement names a different bundle")
    contents = {}
    for role in (
        "model",
        "preprocessing",
        "input_schema",
        "output_schema",
        "environment",
    ):
        (artifact,) = train["outputs"][role]["artifacts"]
        uri = (
            report["runtime"]["environment_uri"]
            if role == "environment"
            else artifacts[role + "_uri"]
        )
        require(
            uri == pins[role]["uri"] == artifact["uri"]
            and artifact["metadata"]["sha256"] == pins[role]["sha256"],
            f"Wrong {role} artifact",
        )
        contents[role] = bundle.get(pins[role])

    with TemporaryDirectory() as folder:
        outputs = {
            k: SimpleNamespace(path=str(Path(folder) / k), metadata={})
            for k in contents
        }
        lineage = fit_sample_model.python_func(inputs_manifest=refs["input"], **outputs)
        for role in ("model", "preprocessing", "input_schema", "output_schema"):
            require(
                Path(outputs[role].path).read_bytes() == contents[role],
                f"Local fit did not reproduce saved {role} bytes",
            )

    data = GcsStore.open(
        root=f"gs://{binding['dataBucket']}/{project}", project=binding["project"]
    )
    inputs = json.loads(data.get(refs["input"]))
    require(
        inputs["dataset"] == refs["dataset"]
        and inputs["assignment"] == refs["assignment"]
        and inputs["strategy"] == "patient_time",
        "Unexpected dataset or assignment",
    )
    verify_refit(lineage=lineage, report=report, training_audit=inputs["audit"]["counts"]["training"])
    require(
        measured["datasetId"] == lineage["dataset_version_id"]
        and measured["splitId"] == lineage["split_version_id"],
        "Measurement used another split",
    )

    def partition(role: str) -> pl.DataFrame:
        return pl.concat(
            [
                read_parquet(data.get(obj))
                for obj in inputs["objects"]
                if obj["split"] == role
            ]
        )

    train_rows = partition("training")
    held = partition("held_out_evaluation")
    require(
        set(train_rows["patient_id"]).isdisjoint(held["patient_id"]), "Patient leakage"
    )
    model = json.loads(contents["model"])
    features, target = model["features"], inputs["target"]
    require(
        population_digest(frame=held, features=features, target=target)
        == proof["populationSha256"],
        "Held-out rows differ from the recorded population",
    )
    require(
        features == inputs["features"]
        and json.loads(contents["preprocessing"])
        == {"operation": "select_numeric_features_in_order", "columns": features},
        "Invalid feature order",
    )
    require(
        json.loads(contents["input_schema"])["columns"]
        == {f: str(held.schema[f]) for f in features}
        and json.loads(contents["output_schema"])
        == {"columns": {"risk_score": "Float64"}},
        "Unexpected prediction schema",
    )
    spec = json.loads(results.get(proof["scoringSpec"]))
    require(
        model["risk_score"]
        == spec["prediction"]
        == "squared_distance_to_class_0_minus_squared_distance_to_class_1",
        "Unsupported scoring rule",
    )
    scores = []
    for values in held.select(features).iter_rows():
        distances = [
            sum(
                (x - c) ** 2
                for x, c in zip(values, model["centers"][label], strict=True)
            )
            for label in ("0", "1")
        ]
        scores.append(distances[0] - distances[1])
    require(
        len(scores) == measured["rows"] and all(map(math.isfinite, scores)),
        "Invalid predictions",
    )
    labels = held[target].to_list()
    require(set(labels) == {0, 1}, "Expected binary holdout labels")
    auc = roc_auc(
        positives=[s for s, y in zip(scores, labels) if y == 1],
        negatives=[s for s, y in zip(scores, labels) if y == 0],
    )
    require(
        measured["metric"] == "roc_auc"
        and math.isclose(auc, measured["score"], abs_tol=1e-12, rel_tol=0),
        "Replayed ROC AUC differs from the published measurement",
    )
    return {
        "project": project,
        "run": run,
        "training_rows": train_rows.height,
        "model": pins["model"],
        "bundle": manifest,
        "training_input": refs["input"],
        "measurement": proof["report"],
        "held_out_rows": len(scores),
        "held_out_patients": held["patient_id"].n_unique(),
        "roc_auc": auc,
        "first_prediction": {
            "features": held.select(features).row(0, named=True),
            "risk_score": scores[0],
        },
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "measurement",
        type=argparse.FileType("r"),
        help="Measurement JSON file or - for stdin",
    )
    with parser.parse_args().measurement as source:
        record = json.load(source)
    try:
        print(json.dumps(verify(record), indent=2))
    except ReplayMismatch as error:
        parser.exit(1, f"Replay mismatch: {error}\n")
