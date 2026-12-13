"""Compare exported predictions to the originating learners using a known binary fixture."""

import hashlib
import io
import json
import sys
from pathlib import Path
from unittest.mock import Mock

import polars as pl
import pytest
from google.cloud import storage
from kfp import dsl
from template_spec import inspect_spec, trial_spec
from tree_recipes import DEFAULTS, compile_recipe, fit_tree, publish

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "data"))
from data.recipe_scoring import CENTROID_RULE, load_bundle, risks
from data.validate_recipe import validation_rows

SYNTHETIC_IMAGE = "registry.example/healthpipe/forest@sha256:" + "1" * 64


def test_centroid_adapter() -> None:
    model = {
        "family": "nearest-centroid",
        "risk_score": CENTROID_RULE,
        "features": ["x"],
        "centers": {"0": [1], "1": [3]},
    }
    assert risks(model=model, rows=pl.DataFrame({"x": [1, 2, 3]})) == [-4, 0, 4]


def test_pinned_bundle_must_match_feature_order_and_types() -> None:
    family, features = "nearest-centroid", ["x", "y"]
    schema = {name: "Int32" for name in features}
    values = {
        "model": {"family": family, "features": features},
        "preprocessing": {
            "operation": "select_numeric_features_in_order",
            "columns": features,
        },
        "environment": {"framework": family},
        "input_schema": {"columns": schema},
        "output_schema": {"columns": {"risk_score": "Float64"}},
    }
    pins = {
        role: {
            "uri": "gs://test/" + role,
            "generation": "1",
            "sha256": hashlib.sha256(json.dumps(value).encode()).hexdigest(),
        }
        for role, value in values.items()
    }
    contents = {
        pins[role]["uri"]: json.dumps(value).encode() for role, value in values.items()
    }
    manifest = json.dumps({"objects": pins}).encode()
    contents["gs://test/bundle"] = manifest
    store = Mock()
    store.get.side_effect = lambda pin: contents[pin["uri"]]
    report = {
        "model_version_id": "centroid-" + hashlib.sha256(manifest).hexdigest(),
        "artifacts": {
            "manifest_uri": "gs://test/bundle",
            "manifest_generation": "1",
            **{
                role + "_uri": pin["uri"]
                for role, pin in pins.items()
                if role != "environment"
            },
        },
        "runtime": {"framework": family, "environment_uri": pins["environment"]["uri"]},
    }
    model, _, _, _ = load_bundle(store=store, report=report, feature_schema=schema)
    assert model == values["model"]
    for incompatible in ({"y": "Int32", "x": "Int32"}, {"x": "Int32", "y": "String"}):
        with pytest.raises(ValueError, match="schema contract"):
            load_bundle(store=store, report=report, feature_schema=incompatible)


@pytest.mark.parametrize("family", ["random-forest", "xgboost", "catboost"])
def test_export_and_score_parity(
    family: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import xgboost as xgb
    from catboost import CatBoostClassifier
    from sklearn.ensemble import RandomForestClassifier

    frame = pl.DataFrame(
        {"x": list(range(24)), "y": [-1, 0, 1] * 8, "label": [0, 0, 1, 1, 0, 1] * 4}
    )
    features = ["x", "y"]
    parquet = io.BytesIO()
    frame.write_parquet(parquet)
    objects: dict[str, bytes] = {}

    def put(name: str, payload: dict | bytes) -> dict:
        content = (
            payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        )
        objects[name] = content
        return {
            "uri": "gs://fixture/" + name,
            "sha256": hashlib.sha256(content).hexdigest(),
            "generation": "1",
        }

    dataset = put(
        "ds",
        {
            "project": "hospitalization-60d",
            "prediction_horizon_days": 60,
            "features": features,
            "target": "label",
        },
    )
    split = put(
        "split",
        {
            "id": "test",
            "dataset": dataset,
            "strategy": "patient_time",
            "audit": {"counts": {"training": {"rows": frame.height}}},
        },
    )
    manifest = put(
        "input",
        {
            "format": "model-lifecycle-model-inputs/v1",
            "features": features,
            "target": "label",
            "dataset": dataset,
            "assignment": split,
            "objects": [
                {**put("train", parquet.getvalue()), "split": "training"},
                {"split": "held_out_evaluation"},
            ],
        },
    )
    bucket = Mock()
    bucket.blob.side_effect = lambda name, generation: Mock(
        download_as_bytes=lambda if_generation_match: objects[name]
    )
    monkeypatch.setattr(storage, "Client", lambda: Mock(bucket=lambda name: bucket))
    fit_tree(
        inputs_manifest=manifest,
        family=family,
        training_parameters={"seed": 42, "trees": 8, "depth": 3},
        model=dsl.Model(uri=str(tmp_path / "model")),
        preprocessing=dsl.Artifact(uri=str(tmp_path / "preprocessing")),
        input_schema=dsl.Artifact(uri=str(tmp_path / "input_schema")),
        output_schema=dsl.Artifact(uri=str(tmp_path / "output_schema")),
        environment=dsl.Artifact(uri=str(tmp_path / "environment")),
    )
    fitted = json.loads((tmp_path / "model").read_bytes())
    x, y = frame.select(features).to_numpy(), frame["label"].to_numpy()
    if family == "random-forest":
        expected = (
            RandomForestClassifier(
                n_estimators=8, max_depth=3, random_state=42, n_jobs=1
            )
            .fit(x, y)
            .predict_proba(x)[:, 1]
        )
    elif family == "xgboost":
        trainer = xgb.train(
            {"objective": "binary:logistic", "seed": 42, "max_depth": 3, "nthread": 1},
            xgb.DMatrix(x, label=y, nthread=1),
            num_boost_round=8,
        )
        expected = trainer.predict(xgb.DMatrix(x, nthread=1))
    else:
        classifier = CatBoostClassifier(
            iterations=8,
            depth=3,
            random_seed=42,
            thread_count=1,
            verbose=False,
            allow_writing_files=False,
        )
        expected = classifier.fit(x, y).predict_proba(x)[:, 1]
    assert risks(model=fitted, rows=frame) == pytest.approx(
        expected.tolist(), abs=1e-12
    )


def test_validation_reader_excludes_training_and_holdout() -> None:
    frame = pl.DataFrame({"patient_id": ["a", "b"], "target": [0, 1]})
    buffer = io.BytesIO()
    frame.write_parquet(buffer)
    ref = {"uri": "gs://owned/split=validation/rows", "split": "validation"}
    store = Mock()
    store.get.return_value = buffer.getvalue()
    manifest = {
        "objects": [{"split": "training"}, ref, {"split": "held_out_evaluation"}],
        "target": "target",
        "audit": {"counts": {"validation": {"rows": 2, "patients": 2, "positives": 1}}},
    }
    assert validation_rows(store=store, manifest=manifest).equals(frame)
    store.get.assert_called_once_with(ref)


@pytest.mark.parametrize("family", ["random-forest", "xgboost", "catboost"])
def test_compiled_recipe_has_reproducible_defaults_and_a_valid_trial_dag(
    family: str, tmp_path: Path
) -> None:
    import yaml
    from kfp.components import load_component_from_text

    output = tmp_path / f"{family}.yaml"
    compile_recipe(family=family, output=output)
    contents = output.read_text()
    defaults = {name: float(value) for name, value in DEFAULTS.items()}
    assert (
        f"#    training_parameters: dict [Default: {defaults}]" in contents.splitlines()
    )
    spec = yaml.safe_load(contents)
    assert (
        spec["root"]["inputDefinitions"]["parameters"]["training_parameters"][
            "defaultValue"
        ]
        == defaults
    )
    assert inspect_spec(spec=spec) == "publish-challenger"
    if family == "random-forest":
        container = spec["deploymentSpec"]["executors"]["exec-fit-tree"]["container"]
        assert container["image"] == "python:3.11-slim"
        assert "scikit-learn==1.6.1" in " ".join(container["command"])
    assert (
        load_component_from_text(
            yaml.safe_dump(trial_spec(spec=spec))
        ).component_spec.name
        == "model-lifecycle-" + family
    )


def test_trial_wrapper_keeps_the_recipe_and_exposes_its_single_publisher() -> None:
    import yaml
    from kfp.components import load_component_from_text

    spec = yaml.safe_load(
        Path(__file__).with_name("model-lifecycle-smoke.yaml").read_bytes()
    )
    assert inspect_spec(spec=spec) == "publish-challenger"
    nested = trial_spec(spec=spec)
    assert (
        load_component_from_text(yaml.safe_dump(nested)).component_spec.name
        == spec["pipelineInfo"]["name"]
    )
    trial = nested["components"]["comp-model-lifecycle-trial"]
    assert trial["dag"]["tasks"] == spec["root"]["dag"]["tasks"]
    assert "trial" in trial["outputDefinitions"]["artifacts"]
    for bad in [{"parameterType": "STRING"}, {}]:
        spec["root"]["inputDefinitions"]["parameters"]["inputs_manifest"] = bad
        with pytest.raises(ValueError, match="object parameter"):
            inspect_spec(spec=spec)


def test_healthpipe_compiles_repeatably_without_runtime_installs(
    tmp_path: Path,
) -> None:
    import yaml
    from kfp.components import load_component_from_text

    outputs = [tmp_path / f"managed-{i}.yaml" for i in range(2)]
    for output in outputs:
        compile_recipe(
            family="random-forest", output=output, healthpipe_image=SYNTHETIC_IMAGE
        )
    contents = outputs[0].read_text()
    assert contents == outputs[1].read_text()
    assert (
        "#    training_parameters: dict [Default: {'seed': 42.0, 'trees': 60.0, 'depth': 4.0}]"
        in contents
    )
    spec = yaml.safe_load(contents)
    for graph in (spec, trial_spec(spec=spec)):
        assert (
            load_component_from_text(yaml.safe_dump(graph)).component_spec.name
            == "model-lifecycle-healthpipe-forest"
        )
    assert inspect_spec(spec=spec) == "publish-challenger"
    assert spec["root"]["inputDefinitions"] == {
        "parameters": {
            "inputs_manifest": {"parameterType": "STRUCT"},
            "training_parameters": {
                "parameterType": "STRUCT",
                "isOptional": True,
                "defaultValue": {"seed": 42.0, "trees": 60.0, "depth": 4.0},
            },
        }
    }
    tasks = spec["root"]["dag"]["tasks"]
    assert set(tasks) == {"fit-tree", "publish-challenger"}
    assert all(not task["cachingOptions"].get("enableCache") for task in tasks.values())
    container = spec["deploymentSpec"]["executors"]["exec-fit-tree"]["container"]
    assert container["image"] == SYNTHETIC_IMAGE
    assert "pip install" not in " ".join(container["command"])
    fit_params = tasks["fit-tree"]["inputs"]["parameters"]
    assert fit_params["provider"] == {"runtimeValue": {"constant": "healthpipe"}}
    assert fit_params["inputs_manifest"] == {
        "componentInputParameter": "inputs_manifest"
    }
    publisher_inputs = tasks["publish-challenger"]["inputs"]
    params = publisher_inputs["parameters"]
    assert params["lineage"] == {
        "taskOutputParameter": {
            "producerTask": "fit-tree",
            "outputParameterKey": "Output",
        }
    }
    for key, value in {
        "pipeline_run_ref": dsl.PIPELINE_JOB_RESOURCE_NAME_PLACEHOLDER,
        "framework": "random-forest",
        "version_prefix": "forest",
    }.items():
        assert params[key] == {"runtimeValue": {"constant": value}}
    assert publisher_inputs["artifacts"] == {
        role: {
            "taskOutputArtifact": {
                "producerTask": "fit-tree",
                "outputArtifactKey": role,
            }
        }
        for role in (
            "model",
            "preprocessing",
            "input_schema",
            "output_schema",
            "environment",
        )
    }


@pytest.mark.parametrize(
    ("family", "image"),
    [
        ("catboost", SYNTHETIC_IMAGE),
        ("xgboost", SYNTHETIC_IMAGE),
        ("random-forest", "registry.example/forest:latest"),
        ("random-forest", "registry.example/forest@sha256:abc"),
        ("random-forest", "registry.example/forest:tag@sha256:" + "c" * 64),
        ("random-forest", "https://registry.example/forest@sha256:" + "c" * 64),
        ("random-forest", "registry.example/forest@sha256:" + "g" * 64),
    ],
)
def test_invalid_healthpipe_option(family: str, image: str, tmp_path: Path) -> None:
    output = tmp_path / "invalid.yaml"
    with pytest.raises(ValueError, match="--healthpipe-image"):
        compile_recipe(family=family, output=output, healthpipe_image=image)
    assert not output.exists()


@pytest.mark.parametrize("existing", [False, True])
def test_healthpipe_registry_uses_immutable_package(
    tmp_path, monkeypatch, existing
) -> None:
    from kfp.registry import RegistryClient
    from requests import HTTPError, Response

    output = tmp_path / "fit.yaml"
    compile_recipe(
        family="random-forest", output=output, healthpipe_image=SYNTHETIC_IMAGE
    )
    contents = output.read_bytes()
    digest = hashlib.sha256(contents).hexdigest()
    package, version = "model-lifecycle-healthpipe-forest", "sha256:" + digest
    repository = "https://us-central1-kfp.pkg.dev/example/recipes"
    response = Response()
    response.status_code = 404
    registry = Mock(spec=RegistryClient)
    if existing:
        registry.get_tag.return_value = {
            "version": f"packages/{package}/versions/{version}"
        }
    else:
        registry.get_tag.side_effect = HTTPError(response=response)
    registry.upload_pipeline.return_value = (package, version)
    registry.download_pipeline.side_effect = lambda **args: Path(
        args["file_name"]
    ).write_bytes(contents)
    monkeypatch.setattr("subprocess.check_output", Mock(return_value="fake-token"))
    monkeypatch.setattr("kfp.registry.RegistryClient", Mock(return_value=registry))
    args = dict(
        path=output,
        family="random-forest",
        repository=repository,
        healthpipe_image=SYNTHETIC_IMAGE,
    )
    assert publish(**args) == f"{repository}/{package}/{version}"
    registry.get_tag.assert_called_once_with(
        package_name=package, tag="build-" + digest
    )
    assert registry.download_pipeline.call_args.kwargs["package_name"] == package
    assert registry.download_pipeline.call_args.kwargs["version"] == version
    if existing:
        registry.upload_pipeline.assert_not_called()
    else:
        registry.upload_pipeline.assert_called_once_with(
            file_name=str(output), tags=["build-" + digest]
        )
        registry.upload_pipeline.return_value = ("wrong-package", version)
        with pytest.raises(ValueError, match="different package"):
            publish(**args)
        registry.upload_pipeline.return_value = (package, "sha256:" + "2" * 64)
        with pytest.raises(ValueError, match="different package digest"):
            publish(**args)
        registry.upload_pipeline.return_value = (package, version)
    registry.download_pipeline.side_effect = lambda **args: Path(
        args["file_name"]
    ).write_bytes(b"changed")
    with pytest.raises(ValueError, match="differs from its compiled bytes"):
        publish(**args)
