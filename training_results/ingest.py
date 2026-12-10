"""Validate a generation-pinned pipeline result and publish an immutable UI receipt."""

import json
import os
import re
import time
from pathlib import Path

import google.auth
from google.auth.transport.requests import AuthorizedSession
from google.cloud import storage
from jsonschema import Draft202012Validator
from objects import GcsStore, document, sha
from referencing import Registry, Resource
from routing import resolve
from validate_recipe import validate

ROOT = Path(__file__).resolve().parents[1]
INBOX = re.compile(r"training-results/v1/([a-z][a-z0-9-]{0,127})/results\.json")
JOB = re.compile(
    r"projects/([a-z0-9-]+)/locations/([a-z0-9-]+)/pipelineJobs/([a-z][a-z0-9-]{0,127})"
)
LIMIT = 128 * 1024


def result_validator() -> Draft202012Validator:
    base = "https://model-lifecycle.invalid/"
    challenger = json.loads(
        (ROOT / "public/challenger-report.schema.json").read_bytes()
    )
    schema = json.loads(
        (ROOT / "public/contracts/training-result-v1.schema.json").read_bytes()
    )
    schema["$id"] = base + "contracts/training-result-v1.schema.json"
    registry = Registry().with_resource(
        base + "challenger-report.schema.json", Resource.from_contents(challenger)
    )
    return Draft202012Validator(schema, registry=registry)


def read_object(blob: storage.Blob, generation: int | None = None) -> bytes:
    blob.reload(if_generation_match=generation, timeout=30)
    if not blob.size or blob.size > LIMIT:
        raise ValueError("Expected a JSON report no larger than 128 KiB.")
    return blob.download_as_bytes(if_generation_match=int(blob.generation), timeout=30)


def ingest(
    *,
    client: storage.Client,
    http: AuthorizedSession,
    bucket: str,
    name: str,
    generation: str,
    project: str,
    training_bucket: str,
    results_bucket: str,
) -> str | None:
    match = INBOX.fullmatch(name)
    if (
        bucket != training_bucket
        or not match
        or not re.fullmatch(r"[1-9][0-9]{0,19}", generation)
    ):
        raise ValueError(
            "Expected a finalized training results object and its generation."
        )

    source_blob = client.bucket(bucket).blob(name, generation=int(generation))
    contents = read_object(source_blob, int(generation))
    result = json.loads(contents)
    result_validator().validate(result)
    report = result["report"]
    metrics = result["training_metrics"]
    if metrics["positives"] >= metrics["rows"]:
        raise ValueError("The training population must contain both outcome classes.")
    run = JOB.fullmatch(report["pipeline_run_ref"])
    active = resolve(stage="dev")
    if (
        not run
        or run[3] != match[1]
        or project != active["project"]
        or run[1] not in (project, active["number"])
        or run[2] != active["region"]
    ):
        raise ValueError(
            "The results file does not identify a run in this ingestion project."
        )

    url = f"https://{run[2]}-aiplatform.googleapis.com/v1/{report['pipeline_run_ref']}"
    # Finalization can precede the publisher task's terminal Vertex state.
    for attempt in range(25):
        response = http.get(url, timeout=15)
        response.raise_for_status()
        job = response.json()
        labels = job["labels"]
        if labels.get("ml_purpose") in {"trial", "qualification"}:
            return None
        if job["state"] == "PIPELINE_STATE_SUCCEEDED":
            break
        if job["state"] not in {
            "PIPELINE_STATE_QUEUED",
            "PIPELINE_STATE_PENDING",
            "PIPELINE_STATE_RUNNING",
        }:
            raise ValueError("The pipeline did not succeed.")
        if attempt < 24:
            time.sleep(5)
    else:
        raise TimeoutError("Vertex has not marked the completed result successful yet.")

    binding = resolve(stage="dev", revision=labels["ml_binding"], historical=True)
    model_project = report["project_id"]
    root = binding["root"].replace("{model}", model_project).rstrip("/") + "/"
    if (
        binding["project"] != project
        or binding["region"] != run[2]
        or not root.startswith(f"gs://{bucket}/")
        or job["serviceAccount"] != binding["runner"]
        or labels["ml_project"] != model_project
        or job["name"]
        not in {
            report["pipeline_run_ref"],
            f"projects/{binding['number']}/locations/{run[2]}/pipelineJobs/{run[3]}",
        }
        or job["runtimeConfig"]["gcsOutputDirectory"].rstrip("/") + "/" != root
    ):
        raise ValueError("The run differs from the approved Dev binding.")

    outputs = {
        (
            item["uri"],
            item["metadata"].get("sha256"),
            item["metadata"].get("training_result_sha256"),
        ): item
        for task in job["jobDetail"]["taskDetails"]
        for item in task.get("outputs", {}).get("challenger", {}).get("artifacts", [])
    }
    if len(outputs) != 1:
        raise ValueError("The run must publish one challenger report.")
    output = next(iter(outputs.values()))
    uri = output["uri"]
    if not uri.startswith(root) or output["metadata"].get(
        "training_result_sha256"
    ) != sha(contents):
        raise ValueError(
            "The result generation does not match the successful Vertex run."
        )

    index = GcsStore(client.bucket(results_bucket), "verified-training-results/v1")
    index_path = job["name"].rsplit("/", 1)[-1] + ".json"
    index_blob = index.bucket.blob(f"{index.prefix}/{index_path}")
    event = {
        "bucket": bucket,
        "name": name,
        "generation": generation,
        "sha256": sha(contents),
    }
    if index_blob.exists(timeout=30):
        existing = json.loads(read_object(index_blob))
        if existing["event"] != event:
            raise ValueError(
                "This run already has a different verified result generation."
            )
        return index_blob.path

    original = client.bucket(bucket).blob(uri.removeprefix(f"gs://{bucket}/"))
    original_bytes = read_object(original)
    if json.loads(original_bytes) != report or output["metadata"].get("sha256") != sha(
        original_bytes
    ):
        raise ValueError(
            "The original challenger report differs from the uploaded result."
        )
    source = {
        "uri": uri,
        "generation": str(original.generation),
        "sha256": sha(original_bytes),
    }
    inputs = binding["horizons"][model_project]
    arguments = job["runtimeConfig"]["parameterValues"]
    if arguments["inputs_manifest"] != inputs["input"]:
        raise ValueError("The pipeline did not use the registered model input.")
    lineage = report["training_data"]
    receipt = {
        "request": {
            "binding": binding["revision"],
            "project": model_project,
            "dataset": "gcs-dataset-" + inputs["dataset"]["sha256"],
            "split": "gcs-split-" + inputs["assignment"]["uri"].split("/")[-2],
        },
        "pins": inputs,
        "target": lineage["target"],
        "horizon": lineage["prediction_horizon_days"],
        "recipe": {"family": report["runtime"]["framework"]},
        "parameters": arguments.get("training_parameters", {}),
    }
    manifest = json.loads(
        GcsStore.open(
            root=f"gs://{binding['dataBucket']}/{model_project}", project=project
        ).get(inputs["input"])
    )
    audit = manifest["audit"]["counts"]["training"]
    if metrics != {key: audit[key] for key in ("rows", "positives")}:
        raise ValueError("Training metrics differ from the pinned population audit.")
    validation = validate(receipt=receipt, report=report, source=source)
    pin = index.put(
        index_path,
        document(
            {
                "schema_version": "1.0",
                "run": job["name"],
                "launchFingerprint": labels.get("ml_receipt", ""),
                "event": event,
                "report": report,
                "source": source,
                "training_metrics": metrics,
                "validation": validation,
            }
        ),
    )
    return pin["uri"]


if __name__ == "__main__":
    credentials, _ = google.auth.default(
        scopes=["https://www.googleapis.com/auth/cloud-platform"]
    )
    project = os.environ["ML_RESULTS_PROJECT"]
    print(
        ingest(
            client=storage.Client(project=project, credentials=credentials),
            http=AuthorizedSession(credentials),
            bucket=os.environ["ML_EVENT_BUCKET"],
            name=os.environ["ML_EVENT_OBJECT"],
            generation=os.environ["ML_EVENT_GENERATION"],
            project=project,
            training_bucket=os.environ["ML_TRAINING_BUCKET"],
            results_bucket=os.environ["ML_RESULTS_BUCKET"],
        )
    )
