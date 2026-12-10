# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["polars==1.27.1", "google-cloud-storage==3.1.0", "google-cloud-bigquery==3.38.0", "xgboost==3.0.2", "catboost==1.2.8"]
# ///
"""Measure a verified model on its environment's published patient-and-time holdout.

Dev models use the Dev horizon pins. QA and Prod reruns pass the pins promoted with their handoff.
"""

import json
import sys

import google.auth
from google.auth import impersonated_credentials
from google.auth.credentials import Credentials
from google.auth.exceptions import DefaultCredentialsError
from google.auth.transport.requests import Request
from manage import materialize
from objects import GcsStore, ObjectPin, document, sha
from population import population_digest
from recipe_scoring import PREFIX, load_bundle, roc_auc, score_auc, scoring_spec, scoring_spec_bytes
from registration import pin, register, snapshot_rows
from routing import resolve, same_pin

__all__ = ["measure", "roc_auc", "scoring_spec"]


class NominationSource(ObjectPin):
    run: str
    completedAt: str


def evaluator_credentials(*, binding: dict) -> Credentials:
    scopes = ["https://www.googleapis.com/auth/cloud-platform"]
    caller, _ = google.auth.default(scopes=scopes)
    if not binding.get("evaluator"):
        return caller
    return impersonated_credentials.Credentials(
        source_credentials=caller,
        target_principal=binding["evaluator"],
        target_scopes=scopes,
        lifetime=900,
    )


def check_evaluator_access(*, revision: str, stage: str = "dev") -> None:
    binding = resolve(stage=stage, revision=revision)
    try:
        evaluator_credentials(binding=binding).refresh(Request())
    except Exception as error:
        # Provider responses can contain sensitive fields. Only emit a known failure category.
        detail = str(error)
        if "iam.serviceAccounts.getAccessToken" in detail:
            raise SystemExit("iam.serviceAccounts.getAccessToken") from None
        if isinstance(error, DefaultCredentialsError) or any(
            marker in detail.lower() for marker in ("invalid_grant", "reauthentication is needed")
        ):
            raise SystemExit("DefaultCredentialsError") from None
        raise SystemExit("Evaluator credential refresh failed.") from None


def measure(
    report: dict,
    *,
    source: NominationSource,
    revision: str,
    stage: str = "dev",
    pins: dict | None = None,
) -> dict:
    binding = resolve(stage=stage, revision=revision, historical=True)
    project_id = report["project_id"]
    inputs = pins if stage != "dev" and pins else binding["horizons"][project_id]
    project = binding["project"]
    credentials = evaluator_credentials(binding=binding)
    data_store = GcsStore.open(
        credentials=credentials,
        root=f"gs://{binding['dataBucket']}/{project_id}",
        project=project,
    )
    receipt = {
        **json.loads(data_store.get(inputs["receipt"])),
        "registration": inputs["receipt"],
    }
    if not same_pin(receipt["dataset"], inputs["dataset"]):
        raise ValueError("Published receipt differs from the approved input.")
    entry = next(a for a in receipt["assignments"] if a["method"] == "patient_time")
    if not same_pin(entry["manifest"], inputs["assignment"]):
        raise ValueError(
            "The registered holdout differs from the binding's pinned assignment."
        )
    dataset_id = "gcs-dataset-" + receipt["dataset"]["sha256"]
    split_id = "gcs-split-" + entry["id"]
    ds = receipt["snapshot"]
    if (
        report.get("project_id") != ds["project"]
        or report.get("training_data")
        != {
            "dataset_version_id": dataset_id,
            "split_version_id": split_id,
            "target": ds["target"],
            "prediction_horizon_days": ds["prediction_horizon_days"],
        }
        or report["runtime"]["framework"] not in PREFIX
    ):
        raise ValueError(
            "Select a supported model trained on this environment’s patient-and-time split."
        )
    bundle_store = GcsStore.open(
        credentials=credentials,
        root=binding["root"].replace("{model}", project_id).rstrip("/"),
        project=project,
    )
    if json.loads(bundle_store.get(source)) != report:
        raise ValueError(
            "The nominated report differs from its generation-pinned Vertex output."
        )
    version = report["model_version_id"]
    features = ds["features"]
    model, prep, objects, artifact = load_bundle(
        store=bundle_store,
        report=report,
        feature_schema={name: ds["schema"][name] for name in features},
    )
    rows = materialize(
        store=data_store,
        receipt=receipt,
        strategy="patient_time",
        role="held_out_evaluation",
    )
    if rows.height != entry["audit"]["counts"]["held_out_evaluation"]["rows"]:
        raise ValueError(
            "The evaluated population differs from the registered holdout."
        )
    result = {
        "modelVersion": version,
        "datasetId": dataset_id,
        "splitId": split_id,
        "metric": "roc_auc",
        "scoringId": "scoring-v1",
        "rows": rows.height,
        "score": score_auc(model=model, rows=rows, target=ds["target"]),
    }

    proof_store = GcsStore.open(
        credentials=credentials,
        root=f"gs://{binding['artifactBucket']}/evaluations/{project_id}",
        project=project,
    )
    spec_bytes = scoring_spec_bytes(preprocessing=prep, family=model["family"])
    spec_pin = proof_store.put(f"specifications/{sha(spec_bytes)}.json", spec_bytes)
    population = population_digest(frame=rows, features=features, target=ds["target"])
    run = source["run"]
    details = {
        **result,
        "proof": {
            "scoringSpec": pin(spec_pin),
            "artifact": artifact,
            "objects": objects,
            "populationSha256": population,
            "modelProject": project_id,
            "target": ds["target"],
            "horizon": ds["prediction_horizon_days"],
            "producer": binding.get("evaluator", "model-lifecycle/builtin-centroid-v1"),
            "run": run,
        },
    }
    content = document(details)
    report_pin = proof_store.put(f"reports/{sha(content)}.json", content)
    batch = snapshot_rows(receipt)
    training = report["training_data"]
    batch["submissions"] = [
        {
            "model_project_id": project_id,
            "pipeline_run_ref": report["pipeline_run_ref"],
            "model_version_id": version,
            "report_schema_version": report["schema_version"],
            "report": pin(source),
            "artifact_manifest": artifact,
            "model_uri": report["artifacts"]["model_uri"],
            "framework": report["runtime"]["framework"],
            "training": {
                "dataset_version_id": dataset_id,
                "split_version_id": split_id,
                "target": ds["target"],
                "horizon_days": training["prediction_horizon_days"],
            },
            "run_completed_at": source["completedAt"],
        }
    ]
    batch["scores"] = [
        {
            "model_project_id": project_id,
            "evaluation_run_ref": report_pin["uri"],
            "model_version_id": version,
            "metric_id": result["metric"],
            "evaluation_split_version_id": split_id,
            "scoring_spec": pin(spec_pin),
            "population_sha256": population,
            "scored_rows": rows.height,
            "score": str(result["score"]),
            "report": pin(report_pin),
            "measured_at": report_pin["created_at"],
        }
    ]
    register(binding=binding, rows=batch, credentials=credentials)
    details["proof"]["report"] = pin(report_pin)
    return details


if __name__ == "__main__":
    if len(sys.argv) in (3, 4) and sys.argv[1] == "--check-evaluator-access":
        check_evaluator_access(revision=sys.argv[2], stage=sys.argv[3] if len(sys.argv) == 4 else "dev")
        sys.exit(0)
    # Optional fourth argument for QA and Prod: {"stage": ..., "pins": {...promoted horizon pins}}.
    route = json.loads(sys.argv[4]) if len(sys.argv) > 4 else {}
    print(
        json.dumps(
            measure(
                json.loads(sys.argv[1]),
                source=json.loads(sys.argv[2]),
                revision=sys.argv[3],
                stage=route.get("stage", "dev"),
                pins=route.get("pins"),
            ),
            allow_nan=False,
        )
    )
