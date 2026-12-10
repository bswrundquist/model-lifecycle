"""Final KFP task for a pipeline that nominates one single-file model bundle."""

from kfp import dsl


@dsl.component(
    base_image="python:3.11-slim", packages_to_install=["google-cloud-storage==3.1.0"]
)
def publish_challenger(
    pipeline_run_ref: str,
    lineage: dict,
    model_name: str,
    framework: str,
    model: dsl.Input[dsl.Model],
    preprocessing: dsl.Input[dsl.Artifact],
    input_schema: dsl.Input[dsl.Artifact],
    output_schema: dsl.Input[dsl.Artifact],
    environment: dsl.Input[dsl.Artifact],
    challenger: dsl.Output[dsl.Artifact],
    version_prefix: str = "model",
):
    """Pin the published files and write the single-model report for ingestion."""
    import hashlib
    import json
    from pathlib import Path

    from google.api_core.exceptions import PreconditionFailed
    from google.cloud import storage

    client = storage.Client()

    def object_at(uri: str):
        bucket, name = uri.removeprefix("gs://").split("/", 1)
        return client.bucket(bucket).blob(name)

    objects = {}
    for role, artifact in {
        "model": model,
        "preprocessing": preprocessing,
        "input_schema": input_schema,
        "output_schema": output_schema,
        "environment": environment,
    }.items():
        blob = object_at(artifact.uri)
        blob.reload()
        generation = int(blob.generation)
        with blob.open("rb", if_generation_match=generation) as contents:
            digest = hashlib.file_digest(contents, "sha256").hexdigest()
        if digest != artifact.metadata["sha256"]:
            raise ValueError(
                f"The published {role} differs from the selected artifact."
            )
        objects[role] = {
            "uri": artifact.uri,
            "generation": str(generation),
            "sha256": digest,
        }

    manifest = (json.dumps({"objects": objects}, sort_keys=True) + "\n").encode()
    version = hashlib.sha256(manifest).hexdigest()
    uri = challenger.uri.rsplit("/", 1)[0] + "/artifacts-" + version + ".json"
    blob = object_at(uri)
    try:
        blob.upload_from_string(
            manifest, content_type="application/json", if_generation_match=0
        )
    except PreconditionFailed:
        blob.reload()
        if blob.download_as_bytes(if_generation_match=int(blob.generation)) != manifest:
            raise ValueError(
                "An existing model manifest contains different object references."
            )

    report = {
        "schema_version": "1.0",
        "project_id": lineage["project_id"],
        "model_version_id": version_prefix + "-" + version,
        "name": model_name,
        "pipeline_run_ref": pipeline_run_ref,
        "artifacts": {
            "model_uri": model.uri,
            "preprocessing_uri": preprocessing.uri,
            "input_schema_uri": input_schema.uri,
            "output_schema_uri": output_schema.uri,
            "manifest_uri": uri,
            "manifest_generation": str(blob.generation),
        },
        "runtime": {
            "framework": framework,
            "environment_uri": environment.uri,
        },
        "training_data": {
            key: value
            for key, value in lineage.items()
            if key not in {"project_id", "training_metrics"}
        },
    }
    path = Path(challenger.path)
    path.parent.mkdir(parents=True, exist_ok=True)
    contents = (json.dumps(report, indent=2) + "\n").encode()
    path.write_bytes(contents)
    challenger.metadata["sha256"] = hashlib.sha256(contents).hexdigest()
    # Write the intake file last so object finalization signals a complete bundle.
    run_id = pipeline_run_ref.rsplit("/", 1)[-1]
    bucket = challenger.uri.removeprefix("gs://").split("/", 1)[0]
    result = object_at(f"gs://{bucket}/training-results/v1/{run_id}/results.json")
    result_bytes = (
        json.dumps(
            {
                "schema_version": "1.0",
                "report": report,
                "training_metrics": lineage["training_metrics"],
            },
            indent=2,
            allow_nan=False,
        )
        + "\n"
    ).encode()
    try:
        result.upload_from_string(
            result_bytes, content_type="application/json", if_generation_match=0
        )
    except PreconditionFailed:
        result.reload()
        if (
            result.download_as_bytes(if_generation_match=int(result.generation))
            != result_bytes
        ):
            raise ValueError("An existing training result differs from this run.")
    challenger.metadata["training_result_sha256"] = hashlib.sha256(
        result_bytes
    ).hexdigest()
    print("Challenger report:", challenger.uri)
