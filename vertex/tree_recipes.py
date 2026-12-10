# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["kfp==2.14.6"]
# ///
"""Compile a versioned tree trainer for the hospitalization input and publisher contracts."""

import argparse
import hashlib
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from kfp import compiler, dsl
from kfp.dsl import component_factory
from kfp.dsl.base_component import BaseComponent
from publisher import publish_challenger

PACKAGES = {
    "random-forest": "scikit-learn==1.6.1",
    "xgboost": "xgboost-cpu==3.0.2",
    "catboost": "catboost==1.2.8",
}
DEFAULTS = {"seed": 42, "trees": 64, "depth": 4}


def fit_tree(
    inputs_manifest: dict,
    family: str,
    training_parameters: dict,
    model: dsl.Output[dsl.Model],
    preprocessing: dsl.Output[dsl.Artifact],
    input_schema: dsl.Output[dsl.Artifact],
    output_schema: dsl.Output[dsl.Artifact],
    environment: dsl.Output[dsl.Artifact],
) -> dict:
    import hashlib
    import io
    import json
    import platform
    from pathlib import Path
    from tempfile import TemporaryDirectory

    import polars as pl
    from google.cloud import storage

    client = storage.Client()

    def read(ref: dict) -> bytes:
        bucket, name = ref["uri"][5:].split("/", 1)
        generation = int(ref["generation"])
        data = (
            client.bucket(bucket)
            .blob(name, generation=generation)
            .download_as_bytes(if_generation_match=generation)
        )
        if hashlib.sha256(data).hexdigest() != ref["sha256"]:
            raise ValueError("Input digest mismatch.")
        return data

    def write(artifact: dsl.Artifact, value: dict) -> None:
        content = (json.dumps(value, sort_keys=True, allow_nan=False) + "\n").encode()
        path = Path(artifact.path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        artifact.metadata["sha256"] = hashlib.sha256(content).hexdigest()

    manifest = json.loads(read(inputs_manifest))
    dataset = json.loads(read(manifest["dataset"]))
    split = json.loads(read(manifest["assignment"]))
    features, target = manifest["features"], manifest["target"]
    if (
        manifest["format"] != "model-lifecycle-model-inputs/v1"
        or split["dataset"] != manifest["dataset"]
        or split["strategy"] != "patient_time"
        or dataset["target"] != target
        or dataset["features"] != features
    ):
        raise ValueError("Unexpected registered target, features or assignment.")
    frames = [
        pl.read_parquet(io.BytesIO(read(obj)), columns=[*features, target])
        for obj in manifest["objects"]
        if obj["split"] == "training"
    ]
    frame = pl.concat(frames)
    if (
        set(frame[target]) != {0, 1}
        or frame.height != split["audit"]["counts"]["training"]["rows"]
    ):
        raise ValueError("Incomplete binary training partition.")
    seed, trees, depth = (training_parameters[k] for k in ("seed", "trees", "depth"))
    if not (0 <= seed <= 2147483647 and 1 <= trees <= 256 and 1 <= depth <= 12):
        raise ValueError("Configuration exceeds the supported tree budget.")
    x, y = frame.select(features).to_numpy(), frame[target].to_numpy()
    fitted = {
        "family": family,
        "features": features,
        "risk_score": "positive_class_probability",
        "parameters": training_parameters,
    }
    if family == "random-forest":
        import sklearn
        from sklearn.ensemble import RandomForestClassifier

        trainer = RandomForestClassifier(
            n_estimators=trees, max_depth=depth, random_state=seed, n_jobs=1
        )
        trainer.fit(x, y)
        forest = []
        for estimator in trainer.estimators_:
            tree = estimator.tree_
            weights = tree.value[:, 0, :]
            forest.append(
                {
                    "feature": tree.feature.tolist(),
                    "threshold": tree.threshold.tolist(),
                    "left": tree.children_left.tolist(),
                    "right": tree.children_right.tolist(),
                    "positive": (weights[:, 1] / weights.sum(axis=1)).tolist(),
                }
            )
        fitted["trees"] = forest
        version = sklearn.__version__
    elif family == "xgboost":
        import xgboost as xgb

        booster = xgb.train(
            {
                "objective": "binary:logistic",
                "seed": seed,
                "max_depth": depth,
                "nthread": 1,
            },
            xgb.DMatrix(x, label=y, nthread=1),
            num_boost_round=trees,
        )
        fitted["native"] = json.loads(booster.save_raw(raw_format="json"))
        version = xgb.__version__
    elif family == "catboost":
        import catboost

        trainer = catboost.CatBoostClassifier(
            iterations=trees,
            depth=depth,
            random_seed=seed,
            thread_count=1,
            verbose=False,
            allow_writing_files=False,
        )
        trainer.fit(x, y)
        with TemporaryDirectory() as directory:
            path = Path(directory) / "model.json"
            trainer.save_model(str(path), format="json")
            fitted["native"] = json.loads(path.read_bytes())
        version = catboost.__version__
    else:
        raise ValueError("Unsupported recipe family.")
    write(model, fitted)
    write(
        preprocessing,
        {"operation": "select_numeric_features_in_order", "columns": features},
    )
    write(
        input_schema, {"columns": {name: str(frame.schema[name]) for name in features}}
    )
    write(output_schema, {"columns": {"risk_score": "Float64"}})
    write(
        environment,
        {"framework": family, "version": version, "python": platform.python_version()},
    )
    return {
        "training_metrics": {
            "rows": frame.height,
            "positives": int(frame[target].sum()),
        },
        "project_id": dataset["project"],
        "dataset_version_id": "gcs-dataset-" + manifest["dataset"]["sha256"],
        "split_version_id": "gcs-split-" + split["id"],
        "target": target,
        "prediction_horizon_days": dataset["prediction_horizon_days"],
    }


def compile_recipe(*, family: str, output: Path) -> None:
    fit = component_factory.create_component_from_func(
        func=fit_tree,
        base_image="python:3.11-slim",
        packages_to_install=[
            "polars==1.27.1",
            "google-cloud-storage==3.1.0",
            PACKAGES[family],
        ],
    )
    prefix = {"random-forest": "forest", "xgboost": "xgb", "catboost": "cat"}[family]

    publisher = publish_challenger
    if not isinstance(publisher, BaseComponent):
        raise TypeError("Expected a compiled challenger publisher.")

    def pipeline(inputs_manifest: dict, training_parameters: dict = DEFAULTS) -> None:
        trained = fit(
            inputs_manifest=inputs_manifest,
            family=family,
            training_parameters=training_parameters,
        )
        published = publisher(
            pipeline_run_ref=dsl.PIPELINE_JOB_RESOURCE_NAME_PLACEHOLDER,
            lineage=trained.outputs["Output"],
            model_name="Hospitalization " + family,
            framework=family,
            version_prefix=prefix,
            model=trained.outputs["model"],
            preprocessing=trained.outputs["preprocessing"],
            input_schema=trained.outputs["input_schema"],
            output_schema=trained.outputs["output_schema"],
            environment=trained.outputs["environment"],
        )
        for task in (trained, published):
            task.set_cpu_limit("1").set_memory_limit("2Gi").set_caching_options(False)

    graph = component_factory.create_graph_component_from_func(
        func=pipeline, name="model-lifecycle-" + family
    )
    compiler.Compiler().compile(pipeline_func=graph, package_path=str(output))
    # KFP renders the YAML header from an unordered protobuf map. Keep its bytes reproducible.
    if output.suffix.lower() in {".yaml", ".yml"}:
        prefix = "#    training_parameters: dict [Default: "
        defaults = {key: float(value) for key, value in DEFAULTS.items()}
        lines = output.read_text().splitlines(keepends=True)
        output.write_text(
            "".join(
                f"{prefix}{defaults}]\n" if line.startswith(prefix) else line
                for line in lines
            )
        )


def publish(*, path: Path, family: str, repository: str) -> str:
    from google.oauth2.credentials import Credentials
    from kfp.registry import RegistryClient
    from requests import HTTPError

    token = subprocess.check_output(
        ["gcloud", "auth", "print-access-token"], text=True
    ).strip()
    client = RegistryClient(host=repository, auth=Credentials(token))
    package = "model-lifecycle-" + family
    tag = "build-" + hashlib.sha256(path.read_bytes()).hexdigest()
    try:
        version = client.get_tag(package_name=package, tag=tag)["version"].split("/")[
            -1
        ]
    except HTTPError as error:
        if error.response is None or error.response.status_code != 404:
            raise
        name, version = client.upload_pipeline(file_name=str(path), tags=[tag])
        if name != package:
            raise ValueError("Registry returned a different package.")
    with TemporaryDirectory() as folder:
        downloaded = Path(folder) / "downloaded.yaml"
        client.download_pipeline(
            package_name=package, version=version, file_name=str(downloaded)
        )
        if downloaded.read_bytes() != path.read_bytes():
            raise ValueError("Downloaded template differs from its compiled bytes.")
    return f"{repository}/{package}/{version}"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("family", choices=PACKAGES)
    parser.add_argument("output", type=Path)
    parser.add_argument(
        "--publish-to",
        help="Digest-version the compiled template in this KFP repository.",
    )
    args = parser.parse_args()
    compile_recipe(family=args.family, output=args.output)
    if args.publish_to:
        print(publish(path=args.output, family=args.family, repository=args.publish_to))
