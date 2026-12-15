"""Synthetic contract tests. Run with Healthpipe's pinned Python and pytest."""

from __future__ import annotations

import json
import subprocess
from copy import deepcopy
from pathlib import Path

import pandas as pd
import pytest
import yaml
from bridge import bridge
from datasets import cohort
from fixtures import prepare
from pins import ContractError, encode, publish, read, safe_path, sha
from templates import qualify
from worker import checkout_for


def test_local_object_diagnostics_distinguish_missing_and_oversized(tmp_path):
    root = tmp_path.resolve()
    path = root / "approved.json"
    with pytest.raises(ContractError, match="missing"):
        read(root, str(path), limit=5)
    path.write_bytes(b"123456")
    with pytest.raises(ContractError, match="exceeds the authorized byte limit"):
        read(root, str(path), limit=5)
    assert read(root, str(path), limit=6) == (b"123456", sha(b"123456"))


@pytest.fixture(scope="module")
def checkout():
    return checkout_for(None)


@pytest.fixture(scope="module")
def study(tmp_path_factory, checkout):
    root = tmp_path_factory.mktemp("runtime-tests").resolve()
    fixtures = prepare(root, checkout, {"environment": "dev"})["datasets"]
    req = {
        **fixtures["binary"],
        "model": "admission",
        "entryPoint": "simple_classification",
        "artifactUri": str(root / "archive"),
        "budget": 3,
        "resources": {"cpu": 2, "memory": 8},
        "commit": subprocess.check_output(
            ["git", "-C", str(checkout), "rev-parse", "HEAD"], text=True
        ).strip(),
    }
    del req["features"]
    return root, fixtures, req


def publication_copy(req, mutate, name):
    data = json.loads(Path(req["inputManifest"]).read_bytes())
    mutate(data)
    content = encode(data)
    output = Path(req["inputManifest"]).with_name(f"{name}.json")
    output.write_bytes(content)
    return {**req, "inputManifest": str(output), "manifestSha256": sha(content)}


def change_assignment(data, transform, name):
    source = Path(data["config"]["split"]["assignment_uri"])
    frame = pd.read_parquet(source)
    transform(frame)
    output = source.with_name(f"{name}.parquet")
    payload = frame.to_parquet(index=False)
    output.write_bytes(payload)
    data["assignmentSha256"] = sha(payload)
    data["config"]["split"]["assignment_uri"] = str(output)


def test_locked_holdout_feature_flexibility(study, checkout):
    root, _, request = study
    full, partial, weak = [
        cohort(root, checkout, {**request, "featureSet": name}) for name in ("all", "partial", "weak")
    ]
    assert full.cfg.features != partial.cfg.features != weak.cfg.features
    assert full.basis["id"] == partial.basis["id"] == weak.basis["id"]
    with pytest.raises(ContractError, match="conflict"):
        cohort(root, checkout, {**request, "featureSet": "weak", "features": full.cfg.features})
    with pytest.raises(ContractError, match="ordered subset"):
        cohort(root, checkout, {**request, "features": ["admission_30d"]})
    assert "patient_id" not in full.basis


@pytest.mark.parametrize(
    ("field", "value", "message"),
    [
        ("environment", "qa", "destination environment"),
        ("target", "unknown", "target or task"),
        ("task", "regression", "target or task"),
        ("entryPoint", "temporal_classification", "patient-and-time"),
        ("budget", 0, "search.budget"),
        ("budget", True, "must be an integer"),
        ("featureSet", "unknown", "ordered subset"),
        ("manifestSha256", "0" * 64, "SHA-256 mismatch"),
        ("entryPoint", "../source", "module name"),
    ],
)
def test_invalid_contract(study, checkout, field, value, message):
    root, _, request = study
    with pytest.raises(ContractError, match=message):
        cohort(root, checkout, {**request, field: value})


def test_group_leakage_and_row_order(study, checkout):
    root, _, request = study

    def leak(frame):
        frame.loc[0, "split"] = "test" if frame.loc[0, "split"] != "test" else "train"

    def reorder(frame):
        frame.loc[[0, 1], "row_position"] = [1, 0]

    for change, expected in ((leak, "Patient appears"), (reorder, "ordered source")):
        name = change.__name__
        bad = publication_copy(
            request, lambda data, change=change, name=name: change_assignment(data, change, name), name
        )
        with pytest.raises(ContractError, match=expected):
            cohort(root, checkout, bad)


def test_temporal_support_and_purge(study, checkout):
    root, fixtures, request = study
    valid = {**request, **fixtures["temporal"], "entryPoint": "temporal_classification"}
    output = cohort(root, checkout, valid)
    assert output.split["returningPatients"] == "disjoint"
    assert output.split["exclusions"]["patient_spans_periods"] > 0
    assert output.split["exclusions"]["label_crosses_cutoff"] > 0
    assert output.split["exclusions"]["post_cutoff_embargo"] > 0
    changed = publication_copy(valid, lambda d: d["config"].update(feature_time=None), "missing-availability")
    with pytest.raises(ContractError, match="Temporal approval"):
        cohort(root, checkout, changed)

    def violate(frame):
        boundary = frame.index[frame.split == "excluded"][0]
        frame.loc[boundary, ["split", "exclusion_reason"]] = ["test", ""]

    invalid = publication_copy(valid, lambda d: change_assignment(d, violate, "purge"), "purge")
    with pytest.raises(ContractError, match="exclusions conflict"):
        cohort(root, checkout, invalid)


def test_bridge_preserves_legacy_holdout(study, checkout):
    root, _, request = study

    def legacy_roles(table):
        table["split"] = table.split.replace(
            {
                "train": "training",
                "test": "held_out_evaluation",
                "tune": "validation",
                "calibration": "validation",
                "threshold": "validation",
            }
        )

    def legacy(data):
        change_assignment(data, legacy_roles, "upstream-legacy")
        data["roles"] = "legacy-three"

    old = publication_copy(request, legacy, "upstream-legacy")
    with pytest.raises(ContractError, match="five named"):
        cohort(root, checkout, old)
    folder = Path(old["inputManifest"]).parent
    converted = bridge(
        root,
        checkout,
        {
            **old,
            "bridgeManifest": str(folder / "derived.json"),
            "bridgeAssignmentUri": str(folder / "derived-roles.parquet"),
        },
    )
    before = cohort(root, checkout, request)
    after = cohort(root, checkout, {**request, **converted})
    assert before.basis["id"] == after.basis["id"]
    for role in ("test", "train"):
        assert before.assignment.split.eq(role).equals(after.assignment.split.eq(role))
    assert len(set(after.assignment.split)) == 5

    def swap(table):
        table["split"] = table.split.replace({"train": "test", "test": "train"})

    altered = publication_copy({**request, **converted}, lambda d: change_assignment(d, swap, "swap"), "swap")
    with pytest.raises(ContractError, match="approved bridge"):
        cohort(root, checkout, altered)


def test_route_immutability_and_storage_barriers(study):
    root, _, _ = study
    target = str(root / "test-object.json")
    assert publish(root, target, b"pinned") == publish(root, target, b"pinned")
    with pytest.raises(ContractError, match="different bytes"):
        publish(root, target, b"substituted")
    assert read(root, target) == (b"pinned", sha(b"pinned"))
    alias = root / "alias"
    alias.symlink_to(Path(target))
    for uri in (
        str(alias),
        "/etc/hosts",
        "../another-run",
        "https://example.org",
        "gs://x/key",
        "gs://bucket/key?token=secret",
        "gs://access@bucket/key",
        "gs://bucket/a/../b",
    ):
        with pytest.raises(ContractError):
            safe_path(root, uri, pinned=True)
    assert safe_path(root, "gs://bucket/key#18446744073709551615", pinned=True).endswith(
        "18446744073709551615"
    )


def test_template_import_identity_and_limits(study, checkout):
    root, _, request = study
    template, ir = qualify(root, checkout, request)
    supplied = {**request, "templateUri": template["uri"], "templateSha256": template["sha256"]}
    checked, graph = qualify(root, checkout, supplied)
    assert template == checked and graph == ir
    with pytest.raises(ContractError, match="Compiled limits"):
        qualify(root, checkout, {**supplied, "resources": {"cpu": 4, "memory": 16}})
    task = ir["root"]["dag"]["tasks"][template["trainerTask"]]
    for field in ("command", "cache", "outputs"):
        tampered = deepcopy(ir)
        if field == "command":
            tampered["deploymentSpec"]["executors"]["exec-nbconvert"]["container"]["command"] = ["unexpected"]
        elif field == "cache":
            tampered["root"]["dag"]["tasks"][template["trainerTask"]]["cachingOptions"] = {
                "enableCache": True
            }
        else:
            del tampered["root"]["outputDefinitions"]["artifacts"]["model_card"]
        content = yaml.safe_dump(tampered).encode()
        candidate = root / f"bad-{field}.yaml"
        candidate.write_bytes(content)
        with pytest.raises(ContractError):
            qualify(
                root, checkout, {**request, "templateUri": str(candidate), "templateSha256": sha(content)}
            )
    assert task["inputs"]["parameters"]["config_uri"]["componentInputParameter"] == "config_uri"


def test_shard_order_mandatory(study, checkout):
    root, _, request = study

    def reverse(data):
        uri = Path(data["inputUri"])
        table = json.loads(uri.read_bytes())
        table["objects"].reverse()
        changed = uri.with_name("reversed.json")
        changed.write_bytes(encode(table))
        data.update(inputUri=str(changed), inputSha256=sha(changed.read_bytes()))

    changed = publication_copy(request, reverse, "different-publication")
    with pytest.raises(ContractError, match="Ordered dataset identity"):
        cohort(root, checkout, changed)


def test_exact_regression_cohort_identity(study, checkout):
    import math

    from datasets import evaluation_basis

    root, fixtures, request = study
    valid = {**request, **fixtures["regression"], "entryPoint": "simple_regression"}
    data = cohort(root, checkout, valid)
    frame = data.frame.copy()
    index = frame.index[data.assignment.split == "test"][0]
    frame.loc[index, data.cfg.target] = math.nextafter(frame.loc[index, data.cfg.target], math.inf)
    revised = evaluation_basis(frame, data.cfg, data.assignment, data.publication, checkout)
    assert revised["cohortSha256"] != data.basis["cohortSha256"]
    assert revised["id"] != data.basis["id"]


def test_frozen_incumbent_rejects_prior_development_patients(study, checkout):
    from scoring import validate_evaluation_basis

    root, _, request = study
    data = cohort(root, checkout, request)
    receipt = {"config": data.cfg.model_dump(mode="json"), "basis": data.basis}
    previous = data.assignment.copy()
    previous.loc[previous.split == "test", "split"] = "train"
    previous.to_parquet(root / "splits.parquet", index=False)
    with pytest.raises(ContractError, match="overlap prior development"):
        validate_evaluation_basis(receipt, data, root)


def test_typed_class_identity_and_publication_boundaries(study, checkout):
    from scoring import validate_evaluation_basis

    root, _, request = study
    data = cohort(root, checkout, request)
    data.basis["classOrder"] = [False, True]
    older = {"basis": {**data.basis, "classOrder": [0, 1]}}
    with pytest.raises(ContractError, match="Incompatible classOrder"):
        validate_evaluation_basis(older, data, root)
    unsafe = publication_copy(
        request,
        lambda doc: doc["config"].update(class_order=[0, 2**53], positive_class=2**53),
        "overflow",
    )
    with pytest.raises(ContractError, match="safe integer range"):
        cohort(root, checkout, unsafe)
    doc = json.loads(Path(request["inputManifest"]).read_bytes())
    doc["definition"] = "Bearer invalid-demo-value"
    content = encode(doc).replace(b"Bearer", b"B\\u0065arer")
    target = Path(request["inputManifest"]).with_name("unsafe.json")
    target.write_bytes(content)
    with pytest.raises(ContractError, match="credentials"):
        cohort(root, checkout, {**request, "inputManifest": str(target), "manifestSha256": sha(content)})


def test_no_unknown_native_overrides(study):
    from worker import dispatch

    root, _, request = study
    with pytest.raises(ContractError, match="Unsupported worker field"):
        dispatch("preflight", {**request, "root": str(root), "num_trials": 100})


def test_card_readiness(study):
    from receipts import card_status

    root, _, _ = study
    card = root / "candidate.html"
    card.write_bytes(b"<html>not closed")
    assert card_status(card, "text/html") == "malformed"
    card.write_bytes(b"<!doctype html><html lang='en'><body></body></html>")
    assert card_status(card, "text/html") == "verified"
    assert card_status(card, "text/plain") == "malformed"
    with card.open("wb") as output:
        output.truncate(25 * 1024 * 1024 + 1)
    assert card_status(card, "text/html") == "oversized"


def test_exact_historical_gcs_read(study, monkeypatch):
    from unittest.mock import Mock

    import pins

    root, _, _ = study
    generation = "18446744073709551615"
    client = Mock()
    bucket = client.return_value.bucket.return_value
    blob = bucket.blob.return_value
    blob.bucket, blob.name = bucket, "manifest.json"
    blob.size, blob.generation = 2, int(generation)
    blob.download_as_bytes.return_value = b"{}"
    monkeypatch.setattr(pins, "_client", client)
    assert read(root, "gs://test-archive/manifest.json#" + generation, sha(b"{}")) == (b"{}", generation)
    bucket.blob.assert_called_with("manifest.json", generation=int(generation))
    blob.download_as_bytes.assert_called_once_with(if_generation_match=int(generation))


def test_multiple_approved_publications_are_disjoint(study, checkout):
    root, _, request = study
    approved = prepare(root, checkout, {"environment": "dev", "publication": "followup"})["datasets"][
        "binary"
    ]
    original = cohort(root, checkout, request)
    second = cohort(root, checkout, {**request, **approved})
    assert not original.frame.patient_id.isin(second.frame.patient_id).any()
    assert not original.frame.encounter_id.isin(second.frame.encounter_id).any()
    assert original.basis["id"] != second.basis["id"]


def test_examples_validate_and_cross_reference_real_evidence():
    from jsonschema import Draft202012Validator, FormatChecker

    folder = Path(__file__).parent
    examples = folder / "evidence"
    study = json.loads((examples / "receipt-example.json").read_bytes())
    approval_bytes = (examples / "publication-example.json").read_bytes()
    approval = json.loads(approval_bytes)
    table_bytes = (examples / "shards-example.json").read_bytes()
    for name, data in (
        ("publication", approval),
        ("healthpipe-config", study["config"]),
        ("healthpipe-receipt", study),
    ):
        schema = json.loads((folder / "schemas" / f"{name}-v1.schema.json").read_bytes())
        Draft202012Validator(schema, format_checker=FormatChecker()).validate(data)
    assert sha(approval_bytes) == study["dataset"]["manifestSha256"]
    assert sha(table_bytes) == approval["inputSha256"] == study["dataset"]["manifest"]["sha256"]
    assert approval["assignmentSha256"] == study["split"]["id"]
    assert [item["sha256"] for item in json.loads(table_bytes)["objects"]] == [
        item["sha256"] for item in study["dataset"]["shards"]
    ]
    assert study["card"] in study["artifacts"]
    assert study["completion"]["canonicalCard"] == "verified"
    for field in ("manifest", "estimator", "fixture", "expectedOutput"):
        assert study["runtime"][field] in study["artifacts"]


def test_source_catalog_only_reads_ordered_metadata(tmp_path, monkeypatch):
    import datasets

    root = tmp_path.resolve()
    example = Path(__file__).parent / "evidence" / "publication-example.json"
    publication = json.loads(example.read_bytes())
    prefix = "gs://test-publications/qa/"
    publication["inputUri"] = prefix + "table.json#100"
    publication["config"]["split"]["assignment_uri"] = prefix + "roles.parquet#102"
    table = encode({"schema_version": 1, "objects": [
        {"uri": prefix + "part-1.parquet", "generation": 999999999999999999, "sha256": "f"*64},
        {"uri": prefix + "part-0.parquet#101", "sha256": "a"*64},
    ]})
    publication["inputSha256"] = sha(table)
    manifest = encode(publication)
    request = {
        **{k: publication[k] for k in ("environment", "owner", "sensitivity", "rows")},
        "task": "binary", "target": "admission_30d", "split": "group",
        "inputManifest": prefix + "binary.json#103", "manifestSha256": sha(manifest),
        "features": publication["featureSets"]["all"],
    }
    reads = []

    def metadata_only(folder, uri, expected):
        reads.append(uri)
        data = {request["inputManifest"]: manifest, publication["inputUri"]: table}[uri]
        assert expected == sha(data)
        return data, uri

    monkeypatch.setattr(datasets, "read", metadata_only)
    result = datasets.source_catalog(root, request)
    assert reads == [request["inputManifest"], result["table"]]
    assert [item["uri"] for item in result["shards"]] == [
        prefix + "part-1.parquet#999999999999999999", prefix + "part-0.parquet#101"
    ]
    assert result["groupKey"] == "patient_id" and result["rowKey"] == "encounter_id"
    with pytest.raises(ContractError, match="differs"):
        datasets.source_catalog(root, {**request, "rows": request["rows"] + 1})
