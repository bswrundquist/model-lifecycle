# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["kfp==2.14.6"]
# ///
"""Compile a versioned tree trainer for the hospitalization input and publisher contracts."""

import argparse
import hashlib
import re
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
HEALTHPIPE_DEFAULTS = {**DEFAULTS, "trees": 60}


def fit_tree(
    inputs_manifest: dict,
    family: str,
    training_parameters: dict,
    model: dsl.Output[dsl.Model],
    preprocessing: dsl.Output[dsl.Artifact],
    input_schema: dsl.Output[dsl.Artifact],
    output_schema: dsl.Output[dsl.Artifact],
    environment: dsl.Output[dsl.Artifact],
    provider: str = "builtin",
) -> dict:
    import hashlib
    import io
    import json
    import os
    import platform
    import re
    from datetime import date, timedelta
    from pathlib import Path
    from tempfile import TemporaryDirectory

    import polars as pl
    from google.cloud import storage

    managed = provider == "healthpipe"
    if provider != "builtin" and (not managed or family != "random-forest"):
        raise ValueError("Unsupported tree recipe provider.")
    if managed:
        limits = {"seed": (0, 2147483647), "trees": (1, 256), "depth": (1, 12)}
        if (
            not isinstance(training_parameters, dict)
            or set(training_parameters) != limits.keys()
            or any(
                type(value) not in (int, float)
                or not low <= value <= high
                or value != int(value)
                for key, (low, high) in limits.items()
                for value in [training_parameters[key]]
            )
        ):
            raise ValueError(
                "Expected integral seed, trees and depth within the supported tree budget."
            )

    client = storage.Client()

    def read(ref: dict) -> bytes:
        if managed and (
            not re.fullmatch(r"gs://[a-z0-9][a-z0-9._-]*/[^\s*?\[\]#]+", ref["uri"])
            or not re.fullmatch(r"[1-9][0-9]{0,19}", ref["generation"])
            or not re.fullmatch(r"[0-9a-f]{64}", ref["sha256"])
        ):
            raise ValueError("Expected an immutable GCS input pin.")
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

    def check_registration() -> None:
        """Check the published contract without opening any nontraining rows."""
        if (
            dataset["format"] != "model-lifecycle-dataset/v1"
            or manifest["strategy"] != "patient_time"
            or not isinstance(dataset["project"], str)
            or not dataset["project"]
            or not re.fullmatch(r"[0-9a-f]{64}", split["id"])
            or manifest["assignment"]["uri"]
            != f"{dataset['root']}/assignments/{split['id']}/manifest.json"
            or type(horizon) is not int
            or horizon < 1
            or not isinstance(target, str)
            or not target
            or not isinstance(features, list)
            or not features
            or any(not isinstance(name, str) or not name for name in features)
            or len(set(features)) != len(features)
            or {target, "patient_id", "prediction_date"}.intersection(features)
        ):
            raise ValueError("Unexpected registered schema, horizon or assignment.")

        roles = ("training", "validation", "held_out_evaluation")
        counts = manifest["audit"]["counts"]
        if counts != split["audit"]["counts"] or set(counts) != set(roles):
            raise ValueError("Input counts differ from the published assignment audit.")
        pairs = {f"{a}__{b}": 0 for i, a in enumerate(roles) for b in roles[i + 1 :]}
        for audit in (manifest["audit"], split["audit"]):
            if audit["row_key_overlap"] != 0 or any(
                audit[key] != pairs
                for key in ("shared_patients", "shared_prediction_dates")
            ):
                raise ValueError(
                    "The patient-and-time audit shows overlapping partitions."
                )
        previous_label = date.min
        for role in roles:
            summary = counts[role]
            rows, positives = summary["rows"], summary["positives"]
            first, last, label = (
                date.fromisoformat(summary[k])
                for k in ("first_date", "last_date", "last_label_date")
            )
            if (
                type(rows) is not int
                or type(positives) is not int
                or not 0 < positives < rows
                or not previous_label < first <= last
                or label != last + timedelta(days=horizon)
            ):
                raise ValueError(
                    "Unexpected class counts or label windows in the assignment audit."
                )
            previous_label = label

        shard_rows = dict.fromkeys((*roles, "excluded"), 0)
        seen_uris, seen_digests = set(), set()
        for obj in manifest["objects"]:
            uri, role, rows = obj["uri"], obj["split"], obj["rows"]
            digest = obj["sha256"]
            prefix = f"{dataset['root']}/model_inputs/assignment_version={split['id']}/split={role}/"
            if (
                role not in shard_rows
                or not uri.startswith(prefix)
                or uri in seen_uris
                or digest in seen_digests
                or type(rows) is not int
                or rows < 1
            ):
                raise ValueError("Duplicate or invalid shard in the input manifest.")
            seen_uris.add(uri)
            seen_digests.add(digest)
            shard_rows[role] += rows
        if any(shard_rows[role] != counts[role]["rows"] for role in roles):
            raise ValueError("Incomplete input manifest shard counts.")
        # The input publication normally omits the assignment's excluded rows.
        if (
            not 0
            <= shard_rows["excluded"]
            == manifest["audit"]["excluded_rows"]
            <= split["audit"]["excluded_rows"]
        ):
            raise ValueError("Excluded shard counts differ from the assignment audit.")

    manifest = json.loads(read(inputs_manifest))
    if manifest["format"] != "model-lifecycle-model-inputs/v1":
        raise ValueError("Unexpected registered input manifest format.")
    dataset = json.loads(read(manifest["dataset"]))
    split = json.loads(read(manifest["assignment"]))
    features, target = manifest["features"], manifest["target"]
    horizon = dataset["prediction_horizon_days"]
    if (
        split["dataset"] != manifest["dataset"]
        or split["strategy"] != "patient_time"
        or dataset["target"] != target
        or dataset["features"] != features
    ):
        raise ValueError("Unexpected registered target, features or assignment.")
    if managed:
        check_registration()
    columns = [*features, target]
    frames = []
    for obj in manifest["objects"]:
        if obj["split"] != "training":
            continue
        contents = read(obj)
        try:
            part = pl.read_parquet(io.BytesIO(contents), columns=columns)
        except pl.exceptions.ColumnNotFoundError as error:
            if not managed:
                raise
            raise ValueError(
                "A training shard is missing a registered column."
            ) from error
        if managed and (
            part.height != obj["rows"]
            or any(
                not dtype.is_numeric() or str(dtype) != dataset["schema"].get(name)
                for name, dtype in part.schema.items()
            )
        ):
            raise ValueError(
                "Training shard differs from its registered schema or row count."
            )
        frames.append(part)
    frame = pl.concat(frames)
    training = split["audit"]["counts"]["training"]
    if (
        set(frame[target]) != {0, 1}
        or frame.height != training["rows"]
        or (managed and frame[target].sum() != training["positives"])
    ):
        raise ValueError("Incomplete binary training partition.")
    if managed and not all(
        frame.select(pl.col(features).is_finite().fill_null(False).all()).row(0)
    ):
        raise ValueError("Expected finite, nonmissing raw numeric predictors.")
    seed, trees, depth = (training_parameters[k] for k in ("seed", "trees", "depth"))
    if not managed and not (
        0 <= seed <= 2147483647 and 1 <= trees <= 256 and 1 <= depth <= 12
    ):
        raise ValueError("Configuration exceeds the supported tree budget.")
    x, y = frame.select(features).to_numpy(), frame[target].to_numpy()
    fitted = {
        "family": family,
        "features": features,
        "risk_score": "positive_class_probability",
        "parameters": training_parameters,
    }
    provider_metadata = {}
    if family == "random-forest":
        import sklearn
        from sklearn.ensemble import RandomForestClassifier

        if managed:
            from healthpipe.forest import binary_forest

            revision = os.environ.get("HEALTHPIPE_GIT_COMMIT", "")
            if not re.fullmatch(r"[0-9a-f]{40}", revision):
                raise ValueError(
                    "The managed training image must record its Healthpipe source revision."
                )
            trainer = binary_forest(
                seed=int(seed), trees=int(trees), depth=int(depth), bootstrap=False
            )
            if type(trainer) is not RandomForestClassifier or hasattr(
                trainer, "estimators_"
            ):
                raise ValueError(
                    "The managed export requires an unfitted bare RandomForestClassifier."
                )
            provider_metadata = {
                "provider": provider,
                "source_revision": revision,
                "fixed_settings": {
                    name: value
                    for name, value in trainer.get_params().items()
                    if name not in {"random_state", "n_estimators", "max_depth"}
                },
            }
        else:
            trainer = RandomForestClassifier(
                n_estimators=trees, max_depth=depth, random_state=seed, n_jobs=1
            )
        trainer.fit(x, y)
        if managed and trainer.classes_.tolist() != [0, 1]:
            raise ValueError("The fitted forest must expose ordered classes [0, 1].")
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
        {
            "framework": family,
            "version": version,
            "python": platform.python_version(),
            **provider_metadata,
        },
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
        "prediction_horizon_days": horizon,
    }


def recipe_name(family: str, healthpipe_image: str | None) -> str:
    if healthpipe_image is None:
        return "model-lifecycle-" + family
    if family != "random-forest":
        raise ValueError("--healthpipe-image is only valid for random-forest.")
    segment = r"[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*"
    if not re.fullmatch(
        rf"[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]+)?(?:/{segment})+@sha256:[0-9a-f]{{64}}",
        healthpipe_image,
    ):
        raise ValueError(
            "--healthpipe-image requires REGISTRY/PATH@sha256:<64 lowercase hex digits>."
        )
    return "model-lifecycle-healthpipe-forest"


def compile_recipe(
    *, family: str, output: Path, healthpipe_image: str | None = None
) -> None:
    package = recipe_name(family, healthpipe_image)
    managed = healthpipe_image is not None
    defaults = HEALTHPIPE_DEFAULTS if managed else DEFAULTS
    fit = component_factory.create_component_from_func(
        func=fit_tree,
        base_image=healthpipe_image or "python:3.11-slim",
        install_kfp_package=not managed,
        packages_to_install=None
        if managed
        else [
            "polars==1.27.1",
            "google-cloud-storage==3.1.0",
            PACKAGES[family],
        ],
    )
    prefix = {"random-forest": "forest", "xgboost": "xgb", "catboost": "cat"}[family]

    publisher = publish_challenger
    if not isinstance(publisher, BaseComponent):
        raise TypeError("Expected a compiled challenger publisher.")

    fit_options = {"provider": "healthpipe"} if managed else {}

    def pipeline(inputs_manifest: dict, training_parameters: dict = defaults) -> None:
        trained = fit(
            inputs_manifest=inputs_manifest,
            family=family,
            training_parameters=training_parameters,
            **fit_options,
        )
        published = publisher(
            pipeline_run_ref=dsl.PIPELINE_JOB_RESOURCE_NAME_PLACEHOLDER,
            lineage=trained.outputs["Output"],
            model_name="Hospitalization Healthpipe Random Forest"
            if managed
            else "Hospitalization " + family,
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
        func=pipeline, name=package
    )
    compiler.Compiler().compile(pipeline_func=graph, package_path=str(output))
    # KFP renders the YAML header from an unordered protobuf map. Keep its bytes reproducible.
    if output.suffix.lower() in {".yaml", ".yml"}:
        header = "#    training_parameters: dict [Default: "
        header_defaults = {key: float(value) for key, value in defaults.items()}
        lines = output.read_text().splitlines(keepends=True)
        output.write_text(
            "".join(
                f"{header}{header_defaults}]\n" if line.startswith(header) else line
                for line in lines
            )
        )


def publish(
    *, path: Path, family: str, repository: str, healthpipe_image: str | None = None
) -> str:
    from google.oauth2.credentials import Credentials
    from kfp.registry import RegistryClient
    from requests import HTTPError

    package = recipe_name(family, healthpipe_image)
    contents = path.read_bytes()
    digest = hashlib.sha256(contents).hexdigest()
    token = subprocess.check_output(
        ["gcloud", "auth", "print-access-token"], text=True
    ).strip()
    client = RegistryClient(host=repository, auth=Credentials(token))
    tag = "build-" + digest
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
    if version != "sha256:" + digest:
        raise ValueError("Registry returned a different package digest.")
    with TemporaryDirectory() as folder:
        downloaded = Path(folder) / "downloaded.yaml"
        client.download_pipeline(
            package_name=package, version=version, file_name=str(downloaded)
        )
        if downloaded.read_bytes() != contents:
            raise ValueError("Downloaded template differs from its compiled bytes.")
    return f"{repository}/{package}/{version}"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("family", choices=PACKAGES)
    parser.add_argument("output", type=Path)
    parser.add_argument(
        "--healthpipe-image",
        help="Digest-qualified training image for the Healthpipe forest.",
    )
    parser.add_argument(
        "--publish-to",
        help="Digest-version the compiled template in this KFP repository.",
    )
    args = parser.parse_args()
    try:
        recipe_name(args.family, args.healthpipe_image)
    except ValueError as error:
        parser.error(str(error))
    options = {"family": args.family, "healthpipe_image": args.healthpipe_image}
    compile_recipe(output=args.output, **options)
    if args.publish_to:
        print(publish(path=args.output, repository=args.publish_to, **options))
