import hashlib
import json
from copy import deepcopy

import pytest
from submit_smoke import ROOT, make_payload, same_submission, verify_inputs
from data import routing


def test_pending_receipt_keeps_its_original_route_when_another_project_is_added(tmp_path, monkeypatch):
    project = "hospitalization-60d"
    original = json.loads((ROOT / "infra/stage-bindings.json").read_bytes())["bindings"]["dev-standalone"]
    updated = deepcopy(original)
    updated["revision"] = "additional-project-test"
    updated["horizons"]["another-project"] = {**original["horizons"][project], "target": "returns", "horizon": 7}
    folder = tmp_path / "infra"
    folder.mkdir()
    registry = {
        "active": {"dev": "dev-standalone"}, "bindings": {"dev-standalone": updated},
        "archive": {original["revision"]: original},
    }
    path = folder / "stage-bindings.json"
    path.write_text(json.dumps(registry))
    monkeypatch.setattr(routing, "ROOT", tmp_path)
    request = {"stage": "dev", "revision": original["revision"]}
    assert routing.resolve(**request, compatible_project=project) == original
    with pytest.raises(ValueError, match="changed"):
        routing.resolve(**request)
    with pytest.raises(ValueError, match="changed"):
        routing.resolve(**request, compatible_project="another-project")
    updated["horizons"][project]["assignment"]["generation"] = "99"
    path.write_text(json.dumps(registry))
    with pytest.raises(ValueError, match="changed"):
        routing.resolve(**request, compatible_project=project)
    assert routing.resolve(**request, historical=True) == original


def test_submission_checks_published_features_target_and_assignment_before_launch() -> (
    None
):
    folder = ROOT / "public/datasets/dev"
    receipt = json.loads((folder / "patient-observations-60d.json").read_bytes())
    manifest = json.loads((folder / "model-inputs-60d.json").read_bytes())
    inputs = json.loads((ROOT / "infra/stage-bindings.json").read_bytes())["bindings"][
        "dev-standalone"
    ]["horizons"]["hospitalization-60d"]
    assignment = {"strategy": "patient_time", "dataset": receipt["dataset"]}
    args = {
        "project": "hospitalization-60d",
        "inputs": inputs,
        "manifest": manifest,
        "dataset": receipt["snapshot"],
        "assignment": assignment,
    }
    verify_inputs(**args)
    for key, changed in (
        ("manifest", {**manifest, "target": "hospitalized_90d"}),
        ("manifest", {**manifest, "features": manifest["features"][1:]}),
        ("dataset", {**receipt["snapshot"], "prediction_horizon_days": 90}),
        ("assignment", {**assignment, "dataset": receipt["registration"]}),
    ):
        with pytest.raises(ValueError, match="selected horizon"):
            verify_inputs(**{**args, key: changed})


def test_lost_submission_response_checks_inputs_runner_root_and_effective_template() -> (
    None
):
    spec = {
        "deploymentSpec": {"executors": {"test": {"container": {"image": "example"}}}}
    }
    payload = {
        "serviceAccount": "runner",
        "labels": {"ml_binding": "dev-standalone-1"},
        "runtimeConfig": {
            "gcsOutputDirectory": "gs://owned/pipelines/model",
            "parameterValues": {"inputs_manifest": {"generation": "1"}},
        },
        "pipelineSpec": spec,
    }
    returned = deepcopy(payload)
    returned["pipelineSpec"]["deploymentConfig"] = {
        "@type": "type.googleapis.com/ml_pipelines.PipelineDeploymentConfig",
        **spec["deploymentSpec"],
    }
    assert same_submission(job=returned, payload=payload)
    for key, change in (
        ("serviceAccount", "other"),
        ("runtimeConfig", {**payload["runtimeConfig"], "parameterValues": {}}),
        ("labels", {"ml_binding": "another-stage"}),
        ("pipelineSpec", {**spec, "deploymentConfig": {"executors": {}}}),
    ):
        assert not same_submission(job={**returned, key: change}, payload=payload)
    template = {
        **payload,
        "templateUri": "https://registry/template/sha256:" + "a" * 64,
    }
    del template["pipelineSpec"]
    assert same_submission(job=template, payload=template)
    assert not same_submission(
        job={**template, "templateUri": "different"}, payload=template
    )


def test_registry_versions_resolve_to_distinct_payloads_on_the_same_frozen_split() -> (
    None
):
    project = "hospitalization-60d"
    config = json.loads((ROOT / "infra/stage-bindings.json").read_bytes())["bindings"][
        "dev-standalone"
    ]
    pins = config["horizons"][project]
    receipt = {
        "request": {
            "project": project,
            "binding": config["revision"],
            "input": pins["input"]["sha256"],
        },
        "runner": config["runner"],
        "root": config["root"].replace("{model}", project),
        "cloudProject": config["project"],
        "region": config["region"],
        "pins": pins,
        "kind": "train",
    }
    repository = "https://us-central1-kfp.pkg.dev/ml-lifecycle-dev/model-lifecycle/example/sha256:"
    first, second = (
        {**receipt, "recipe": {"template": repository + digest, "digest": digest}}
        for digest in ("a" * 64, "b" * 64)
    )

    def payload(frozen: dict) -> dict:
        return make_payload(config=config, model_project=project, receipt=frozen)

    original, replacement = payload(first), payload(second)
    assert original["runtimeConfig"] == replacement["runtimeConfig"]
    assert original["templateUri"] == first["recipe"]["template"]
    assert replacement["templateUri"] == second["recipe"]["template"]
    assert same_submission(job=original, payload=payload(first))
    assert not same_submission(job=original, payload=replacement)
    tuned = {**first, "parameters": {"learning_rate": 0.00001}}
    # The JS server writes this finite number in fixed notation. Python normally uses an exponent.
    serialized = json.dumps(tuned, sort_keys=True, separators=(",", ":")).replace(
        "1e-05", "0.00001"
    )
    tuned_payload = make_payload(
        config=config,
        model_project=project,
        receipt=json.loads(serialized),
        canonical_receipt=serialized,
    )
    assert (
        tuned_payload["labels"]["ml_receipt"]
        == hashlib.sha256(serialized.encode()).hexdigest()[:63]
    )
    assert (
        tuned_payload["runtimeConfig"]["parameterValues"]["training_parameters"]
        == tuned["parameters"]
    )
    for stale in (
        {**first, "runner": "another-runner"},
        {**first, "request": {**first["request"], "binding": "old-binding"}},
        {**first, "pins": {**pins, "assignment": pins["input"]}},
        {**first, "recipe": {**first["recipe"], "digest": second["recipe"]["digest"]}},
    ):
        with pytest.raises(ValueError, match="launch receipt"):
            payload(stale)


def test_custom_model_compares_against_its_declared_contract_before_submission() -> (
    None
):
    project = "readmission-review"
    inputs = {
        "target": "readmitted",
        "horizon": 14,
        "dataset": {"uri": "dataset"},
        "assignment": {"uri": "split"},
    }
    dataset = {
        "project": project,
        "features": ["score"],
        "prediction_horizon_days": 14,
        "target": "readmitted",
    }
    manifest = {
        "dataset": inputs["dataset"],
        "assignment": inputs["assignment"],
        "strategy": "patient_time",
        "features": ["score"],
        "target": "readmitted",
    }
    args = {
        "project": project,
        "inputs": inputs,
        "dataset": dataset,
        "manifest": manifest,
        "assignment": {"dataset": inputs["dataset"], "strategy": "patient_time"},
    }
    verify_inputs(**args)
    for key, value in (("horizon", 7), ("target", "hospitalized_30d")):
        with pytest.raises(ValueError, match="selected horizon"):
            verify_inputs(**{**args, "inputs": {**inputs, key: value}})
