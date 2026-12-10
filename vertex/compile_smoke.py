# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["kfp==2.14.6"]
# ///
"""Compile a Vertex example that hands one selected model to Model Lifecycle."""

import argparse
import json
from pathlib import Path

from kfp import compiler, dsl
from publisher import publish_challenger

APP = Path(__file__).resolve().parents[1]
SAMPLE_INPUT = json.loads((APP / "data/registered/model-inputs.json").read_text())[
    "manifest"
]


@dsl.component(
    base_image="python:3.11-slim",
    packages_to_install=["polars==1.27.1", "google-cloud-storage==3.1.0"],
)
def fit_sample_model(
    inputs_manifest: dict,
    model: dsl.Output[dsl.Model],
    preprocessing: dsl.Output[dsl.Artifact],
    input_schema: dsl.Output[dsl.Artifact],
    output_schema: dsl.Output[dsl.Artifact],
    environment: dsl.Output[dsl.Artifact],
) -> dict:
    """Use only the pinned training partition of the synthetic hospitalization cohort."""
    import hashlib
    import io
    import json
    import platform
    from pathlib import Path

    import polars as pl
    from google.cloud import storage

    client = storage.Client()

    def read_ref(ref: dict) -> bytes:
        bucket, name = ref["uri"].removeprefix("gs://").split("/", 1)
        generation = int(ref["generation"])
        blob = client.bucket(bucket).blob(name, generation=generation)
        contents = blob.download_as_bytes(if_generation_match=generation)
        if hashlib.sha256(contents).hexdigest() != ref["sha256"]:
            raise ValueError(f"Checksum mismatch for {ref['uri']}.")
        return contents

    def save(artifact, value: dict) -> None:
        path = Path(artifact.path)
        path.parent.mkdir(parents=True, exist_ok=True)
        contents = (json.dumps(value, sort_keys=True, allow_nan=False) + "\n").encode()
        path.write_bytes(contents)
        artifact.metadata["sha256"] = hashlib.sha256(contents).hexdigest()

    inputs = json.loads(read_ref(inputs_manifest))
    dataset = json.loads(read_ref(inputs["dataset"]))
    assignment = json.loads(read_ref(inputs["assignment"]))
    if (
        inputs["format"] != "model-lifecycle-model-inputs/v1"
        or assignment["dataset"] != inputs["dataset"]
    ):
        raise ValueError(
            "Expected a model-input manifest for one registered dataset and assignment."
        )
    features, target = inputs["features"], inputs["target"]
    if features != dataset["features"] or target != dataset["target"]:
        raise ValueError(
            "The predictors and target must match the registered snapshot."
        )
    rows = pl.concat(
        [
            pl.read_parquet(io.BytesIO(read_ref(obj)), columns=[*features, target])
            for obj in inputs["objects"]
            if obj["split"] == "training"
        ]
    )
    if rows.height != assignment["audit"]["counts"]["training"]["rows"] or set(
        rows[target]
    ) != {0, 1}:
        raise ValueError(
            "The binary training partition has incomplete labels or an unexpected row count."
        )
    centers = {
        str(label): list(
            rows.filter(pl.col(target) == label).select(features).mean().row(0)
        )
        for label in (0, 1)
    }
    save(
        model,
        {
            "family": "nearest-centroid",
            "features": features,
            "centers": centers,
            "risk_score": "squared_distance_to_class_0_minus_squared_distance_to_class_1",
        },
    )
    save(
        preprocessing,
        {"operation": "select_numeric_features_in_order", "columns": features},
    )
    save(input_schema, {"columns": {name: str(rows.schema[name]) for name in features}})
    save(output_schema, {"columns": {"risk_score": "Float64"}})
    save(
        environment,
        {
            "python": platform.python_version(),
            "polars": pl.__version__,
            "framework": "nearest-centroid",
        },
    )
    return {
        "training_metrics": {
            "rows": rows.height,
            "positives": int(rows[target].sum()),
        },
        "project_id": dataset["project"],
        "dataset_version_id": "gcs-dataset-" + inputs["dataset"]["sha256"],
        "split_version_id": "gcs-split-" + assignment["id"],
        "target": target,
        "prediction_horizon_days": dataset["prediction_horizon_days"],
    }


def training_tasks(inputs_manifest: dict) -> None:
    fitted = fit_sample_model(inputs_manifest=inputs_manifest)
    published = publish_challenger(
        pipeline_run_ref=dsl.PIPELINE_JOB_RESOURCE_NAME_PLACEHOLDER,
        lineage=fitted.outputs["Output"],
        model_name="Hospitalization centroid candidate",
        framework="nearest-centroid",
        version_prefix="centroid",
        model=fitted.outputs["model"],
        preprocessing=fitted.outputs["preprocessing"],
        input_schema=fitted.outputs["input_schema"],
        output_schema=fitted.outputs["output_schema"],
        environment=fitted.outputs["environment"],
    )
    # A smoke run publishes its own output objects and report for the current run.
    for task in (fitted, published):
        task.set_cpu_limit("1").set_memory_limit("1Gi").set_caching_options(False)


@dsl.pipeline(name="model-lifecycle-smoke")
def smoke_pipeline(inputs_manifest: dict = SAMPLE_INPUT):
    training_tasks(inputs_manifest=inputs_manifest)


@dsl.pipeline(name="model-lifecycle-smoke")
def environment_pipeline(inputs_manifest: dict):
    training_tasks(inputs_manifest=inputs_manifest)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--environment-template",
        type=Path,
        help="Write the standalone project template with a required, generation-pinned input manifest.",
    )
    output = parser.parse_args().environment_template
    compiler.Compiler().compile(
        pipeline_func=environment_pipeline if output else smoke_pipeline,
        package_path=str(
            output or Path(__file__).with_name("model-lifecycle-smoke.yaml")
        ),
    )
