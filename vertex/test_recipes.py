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
from tree_recipes import DEFAULTS, compile_recipe, fit_tree

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "data"))
from data.recipe_scoring import CENTROID_RULE, load_bundle, risks
from data.validate_recipe import validation_rows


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
