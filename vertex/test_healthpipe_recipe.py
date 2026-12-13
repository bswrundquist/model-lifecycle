"""Opt-in local integration against the real Healthpipe factory and Lifecycle adapters."""

import copy
import io
import json
import os
import platform
import sys
from datetime import date, datetime, timedelta, timezone
from importlib.metadata import version
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import jsonschema
import numpy as np
import polars as pl
import pytest
import score_challenger
import yaml
from google.api_core.exceptions import NotFound, PreconditionFailed
from google.cloud import storage
from objects import GcsStore, document, sha
from population import population_digest
from publisher import publish_challenger
from recipe_scoring import load_bundle, risks, roc_auc, scoring_spec_bytes
from sklearn.metrics import roc_auc_score
from test_recipes import SYNTHETIC_IMAGE
from training_results import ingest
from tree_recipes import compile_recipe, fit_tree
from validate_recipe import validate

PROJECT = "hospitalization-60d"
TARGET = "hospitalized_60d"
FEATURES = ["z_measure", "a_measure"]
JOB = "projects/synthetic/locations/us-central1/pipelineJobs/managed-canary"
ROOT = f"gs://synthetic-data/{PROJECT}"
OUTPUT = f"gs://synthetic-runs/pipelines/{PROJECT}"
RESULTS = "training-results/v1/managed-canary/results.json"
CREATED = datetime(2026, 12, 10, tzinfo=timezone.utc)
PARAMETERS = {"seed": 42.0, "trees": 60.0, "depth": 4.0}
ROLES = ("training", "validation", "held_out_evaluation")


class FakeGCS:
    """Record every object read and require generation preconditions."""

    def __init__(self):
        self.objects = {}
        self.reads = []
        self.allowed_data = None

    def put(self, uri, value):
        contents = value if isinstance(value, bytes) else document(value)
        versions = self.objects.setdefault(uri, {})
        generation = max(versions, default=0) + 1
        versions[generation] = contents
        return dict(
            uri=uri,
            generation=str(generation),
            sha256=sha(contents),
            created_at=CREATED.isoformat(),
        )

    def bucket(self, name):
        return SimpleNamespace(
            name=name,
            blob=lambda path, generation=None: self.blob(name, path, generation),
        )

    def blob(self, bucket, name, generation):
        uri = f"gs://{bucket}/{name}"
        handle = SimpleNamespace(
            path=f"/b/{bucket}/o/{name}",
            name=name,
            generation=generation,
            time_created=CREATED,
        )

        def reload(if_generation_match=None, **_):
            versions = self.objects.get(uri, {})
            selected = (
                generation if generation is not None else max(versions, default=0)
            )
            if selected not in versions:
                raise NotFound(uri)
            if if_generation_match is not None and selected != if_generation_match:
                raise PreconditionFailed(uri)
            handle.generation = selected
            handle.size = len(versions[selected])

        def download_as_bytes(*, if_generation_match, **_):
            assert type(if_generation_match) is int
            reload(if_generation_match=if_generation_match)
            if self.allowed_data is not None and uri.startswith(ROOT + "/"):
                assert uri in self.allowed_data, f"Unexpected data read: {uri}"
            self.reads.append((uri, if_generation_match))
            return self.objects[uri][if_generation_match]

        def upload_from_string(contents, *, if_generation_match, content_type, **_):
            assert if_generation_match == 0
            if uri in self.objects:
                raise PreconditionFailed(uri)
            self.put(uri, contents)
            reload()

        handle.download_as_bytes = download_as_bytes
        handle.open = lambda mode, **kwargs: io.BytesIO(download_as_bytes(**kwargs))
        handle.reload = reload
        handle.upload_from_string = upload_from_string
        handle.exists = lambda **_: uri in self.objects
        return handle


def parquet(frame):
    buffer = io.BytesIO()
    frame.write_parquet(buffer)
    return buffer.getvalue()


def population_hash(frame):
    # Independent encoding of this fixture's registered patient-day population.
    lines = [
        json.dumps(
            [
                row["patient_id"],
                row["prediction_date"].isoformat(),
                row[TARGET],
                *(row[name] for name in FEATURES),
            ],
            separators=(",", ":"),
        )
        for row in sorted(
            frame.to_dicts(), key=lambda r: (r["patient_id"], r["prediction_date"])
        )
    ]
    return sha(("\n".join(lines) + "\n").encode())


@pytest.fixture
def factory(monkeypatch):
    if os.environ.get("MODEL_LIFECYCLE_HEALTHPIPE_SMOKE") == "1":
        import healthpipe.forest as forest

        for package, expected in {
            "scikit-learn": "1.7.2",
            "polars": "1.27.1",
            "google-cloud-storage": "3.1.0",
            "kfp": "2.14.6",
        }.items():
            assert version(package) == expected
        return forest
    return pytest.importorskip(
        "healthpipe.forest", reason="Requires the opt-in managed Healthpipe runtime"
    )


@pytest.fixture
def registered(monkeypatch, tmp_path, factory):
    store = FakeGCS()
    monkeypatch.setattr(storage, "Client", lambda **_: store)
    monkeypatch.setenv(
        "HEALTHPIPE_GIT_COMMIT", os.environ.get("HEALTHPIPE_GIT_COMMIT", "2" * 40)
    )
    raw = np.random.default_rng(42).normal([100, 50], [10, 8], size=(400, 2))
    y = (raw.sum(axis=1) > 150).astype(np.int8)
    dates = [date(2026, m, 1) for m in (1, 2, 5, 8)]
    frames = [
        pl.DataFrame(
            {
                "patient_id": [f"synthetic-{i:04}" for i in range(start, stop)],
                "prediction_date": [day] * (stop - start),
                "label_available_date": [day + timedelta(days=60)] * (stop - start),
                FEATURES[0]: raw[start:stop, 0],
                FEATURES[1]: raw[start:stop, 1],
                TARGET: y[start:stop],
            }
        )
        for start, stop, day in zip(
            (0, 150, 300, 350), (150, 300, 350, 400), dates, strict=True
        )
    ]
    parts = dict(zip(ROLES, (pl.concat(frames[:2]), *frames[2:]), strict=True))
    sources = [
        {
            **store.put(
                f"{ROOT}/model_data/event_date={day}/source.parquet", parquet(frame)
            ),
            "event_date": str(day),
            "rows": frame.height,
        }
        for day, frame in zip(dates, frames, strict=True)
    ]
    schema = {k: str(v) for k, v in frames[0].schema.items()}
    snapshot = {
        "format": "model-lifecycle-dataset/v1",
        "project": PROJECT,
        "root": ROOT,
        "batch": [],
        "parent": None,
        "grain": ["patient_id", "prediction_date"],
        "target": TARGET,
        "target_definition": "Synthetic binary outcome",
        "prediction_horizon_days": 60,
        "features": FEATURES,
        "schema": schema,
        "labels_through": "2026-11-30",
        "objects": sources,
        "profile": {
            "rows": len(raw),
            "patients": len(raw),
            "start": str(dates[0]),
            "end": str(dates[-1]),
        },
    }
    dataset = store.put(f"{ROOT}/datasets/snapshot/manifest.json", snapshot)
    counts = {
        role: dict(
            rows=part.height,
            patients=part["patient_id"].n_unique(),
            positives=part[TARGET].sum(),
            first_date=str(part["prediction_date"].min()),
            last_date=str(part["prediction_date"].max()),
            last_label_date=str(part["label_available_date"].max()),
        )
        for role, part in parts.items()
    }
    pairs = {f"{a}__{b}": 0 for i, a in enumerate(ROLES) for b in ROLES[i + 1 :]}
    audit = dict(
        counts=counts,
        row_key_overlap=0,
        shared_patients=pairs,
        shared_prediction_dates=pairs,
        excluded_rows=0,
        exclusions=[],
    )
    definition = store.put(
        f"{ROOT}/definitions/policy.json", {"prediction_horizon_days": 60}
    )
    assignment_id = sha(
        document(
            {"dataset": dataset, "definition": definition, "strategy": "patient_time"}
        )
    )
    members = {}
    for role, part in parts.items():
        key = f"{ROOT}/split_data/assignment_version={assignment_id}/split={role}/members.parquet"
        members[role] = {
            **store.put(key, parquet(part.select(snapshot["grain"]))),
            "split": role,
            "rows": part.height,
        }
    assignment_doc = dict(
        id=assignment_id,
        dataset=dataset,
        strategy="patient_time",
        audit=audit,
        definition=definition,
        objects=list(members.values()),
    )
    assignment = store.put(
        f"{ROOT}/assignments/{assignment_id}/manifest.json", assignment_doc
    )
    receipt = store.put(
        f"{ROOT}/registrations/synthetic.json",
        {
            "format": "model-lifecycle-gcs/v1",
            "dataset": dataset,
            "snapshot": snapshot,
            "definition": definition,
            "assignments": [
                dict(
                    method="patient_time",
                    id=assignment_id,
                    audit=audit,
                    manifest=assignment,
                )
            ],
        },
    )
    shard_roles = ("training", "training", "validation", "held_out_evaluation")
    shards = []
    for role, day, frame in zip(shard_roles, dates, frames, strict=True):
        key = f"{ROOT}/model_inputs/assignment_version={assignment_id}/split={role}/event_month={day}/part.parquet"
        shards.append(
            {**store.put(key, parquet(frame)), "split": role, "rows": frame.height}
        )
    # Interleave a validation reference without changing the order of training shards.
    manifest = dict(
        format="model-lifecycle-model-inputs/v1",
        strategy="patient_time",
        dataset=dataset,
        assignment=assignment,
        features=FEATURES,
        target=TARGET,
        audit=audit,
        objects=[shards[i] for i in (0, 2, 1, 3)],
    )
    input_uri = f"{ROOT}/model_input_manifests/{assignment_id}.json"
    inputs = store.put(input_uri, manifest)
    pins = dict(
        input=inputs,
        dataset=dataset,
        assignment=assignment,
        receipt=receipt,
        target=TARGET,
        horizon=60,
    )
    binding = {
        "revision": "synthetic-binding",
        "project": "synthetic",
        "number": "1234",
        "region": "us-central1",
        "dataBucket": "synthetic-data",
        "artifactBucket": "synthetic-proof",
        "root": "gs://synthetic-runs/pipelines/{model}/",
        "runner": "synthetic-runner",
        "horizons": {PROJECT: pins},
    }
    for module in (ingest, score_challenger):
        monkeypatch.setattr(module, "resolve", lambda **_: binding)
    monkeypatch.setattr("routing.resolve", lambda **_: binding)
    monkeypatch.setattr(
        score_challenger, "evaluator_credentials", Mock(return_value=None)
    )
    monkeypatch.setattr(score_challenger, "register", Mock())
    reserved = dict(
        request=dict(
            binding=binding["revision"],
            project=PROJECT,
            dataset="gcs-dataset-" + dataset["sha256"],
            split="gcs-split-" + assignment_id,
        ),
        pins=pins,
        target=TARGET,
        horizon=60,
        recipe={"family": "random-forest"},
        parameters=PARAMETERS,
    )
    artifacts = {
        role: SimpleNamespace(
            uri=f"{OUTPUT}/fit/{role}", path=str(tmp_path / role), metadata={}
        )
        for role in (
            "model",
            "preprocessing",
            "input_schema",
            "output_schema",
            "environment",
        )
    }
    store.allowed_data = {
        inputs["uri"],
        dataset["uri"],
        assignment["uri"],
        shards[0]["uri"],
        shards[1]["uri"],
    }
    return SimpleNamespace(
        store=store,
        manifest=manifest,
        assignment_doc=assignment_doc,
        inputs=inputs,
        parts=parts,
        shards=shards,
        raw=raw,
        y=y,
        sources=sources,
        members=members,
        files=artifacts,
        pins=pins,
        reserved=reserved,
        binding=binding,
    )


def fit(case, *, func=fit_tree, parameters=PARAMETERS):
    return func(
        inputs_manifest=case.inputs,
        family="random-forest",
        provider="healthpipe",
        training_parameters=parameters,
        **case.files,
    )


def test_managed_fit_publish_validate_and_evaluate(
    registered, factory, tmp_path, monkeypatch
):
    case = registered
    store = case.store
    real_factory = factory.binary_forest
    learner = real_factory(seed=42, trees=60, depth=4, bootstrap=False)
    constructor = Mock(return_value=learner)
    monkeypatch.setattr(factory, "binary_forest", constructor)
    # Execute the lightweight component source KFP put in the container command.
    spec_path = tmp_path / "compiled.yaml"
    compile_recipe(
        family="random-forest", output=spec_path, healthpipe_image=SYNTHETIC_IMAGE
    )
    spec = yaml.safe_load(spec_path.read_text())
    namespace = {}
    command = spec["deploymentSpec"]["executors"]["exec-fit-tree"]["container"][
        "command"
    ]
    exec(command[-1], namespace)
    lineage = fit(case, func=namespace["fit_tree"])
    constructor.assert_called_once_with(seed=42, trees=60, depth=4, bootstrap=False)
    expected_reads = [
        case.pins[key] for key in ("input", "dataset", "assignment")
    ] + case.shards[:2]
    assert store.reads == [
        (pin["uri"], int(pin["generation"])) for pin in expected_reads
    ]
    assert lineage["training_metrics"] == {
        "rows": 300,
        "positives": int(case.y[:300].sum()),
    }
    assert (lineage["project_id"], lineage["prediction_horizon_days"]) == (PROJECT, 60)
    assert lineage["target"] == TARGET
    assert lineage["dataset_version_id"] == case.reserved["request"]["dataset"]
    assert lineage["split_version_id"] == case.reserved["request"]["split"]
    expected_file_bytes = {
        role: Path(artifact.path).read_bytes() for role, artifact in case.files.items()
    }
    # Fit again with modified inaccessible objects, including new generations.
    altered_manifest = copy.deepcopy(case.manifest)
    for obj in altered_manifest["objects"]:
        if obj["split"] != "training":
            altered = case.parts[obj["split"]].with_columns(
                pl.lit(-1e9).alias(FEATURES[0])
            )
            obj.update(store.put(obj["uri"], parquet(altered)))
    altered_pin = store.put(case.inputs["uri"], altered_manifest)
    monkeypatch.setattr(factory, "binary_forest", real_factory)
    original_pin, case.inputs = case.inputs, altered_pin
    assert fit(case) == lineage
    case.inputs = original_pin
    for role, contents in expected_file_bytes.items():
        artifact = case.files[role]
        assert Path(artifact.path).read_bytes() == contents
        assert artifact.metadata["sha256"] == sha(contents)
        store.put(artifact.uri, contents)
    challenger = SimpleNamespace(
        uri=f"{OUTPUT}/publish/challenger",
        path=str(tmp_path / "challenger"),
        metadata={},
    )
    publish_args = dict(
        pipeline_run_ref=JOB,
        lineage=lineage,
        model_name="Synthetic Healthpipe",
        framework="random-forest",
        version_prefix="forest",
        challenger=challenger,
        **case.files,
    )
    publish_challenger.python_func(**publish_args)
    contents = Path(challenger.path).read_bytes()
    report = json.loads(contents)
    report_pin = store.put(challenger.uri, contents)
    result_uri = "gs://synthetic-runs/" + RESULTS
    result_contents = store.objects[result_uri][1]
    jsonschema.validate(
        report, json.loads(Path("public/challenger-report.schema.json").read_bytes())
    )
    result = json.loads(result_contents)
    ingest.result_validator().validate(result)
    assert result == {
        "schema_version": "1.0",
        "report": report,
        "training_metrics": lineage["training_metrics"],
    }
    assert report["pipeline_run_ref"] == JOB
    assert report["runtime"]["environment_uri"] == case.files["environment"].uri
    assert challenger.metadata == {
        "sha256": sha(contents),
        "training_result_sha256": sha(result_contents),
    }
    output_metadata = challenger.metadata.copy()
    publish_challenger.python_func(**publish_args)
    assert Path(challenger.path).read_bytes() == contents and store.objects[
        result_uri
    ] == {1: result_contents}
    with pytest.raises(ValueError, match="training result differs"):
        publish_challenger.python_func(
            **{**publish_args, "model_name": "Different response"}
        )
    assert store.objects[result_uri] == {1: result_contents}

    reader = GcsStore.open(root=OUTPUT, project="synthetic")
    feature_schema = dict.fromkeys(FEATURES, "Float64")
    model, prep, objects, bundle_pin = load_bundle(
        store=reader, report=report, feature_schema=feature_schema
    )
    assert report["model_version_id"] == "forest-" + sha(reader.get(bundle_pin))
    assert json.dumps(model["parameters"], sort_keys=True) == json.dumps(
        PARAMETERS, sort_keys=True
    )
    for role, ref in objects.items():
        assert ref == {
            "uri": case.files[role].uri,
            "generation": "1",
            "sha256": sha(expected_file_bytes[role]),
        }
    environment = json.loads(reader.get(objects["environment"]))
    assert environment["provider"] == "healthpipe"
    assert environment["source_revision"] == os.environ["HEALTHPIPE_GIT_COMMIT"]
    assert environment["version"] == version("scikit-learn")
    assert environment["python"] == platform.python_version()
    assert {
        k: environment["fixed_settings"][k]
        for k in ("min_samples_leaf", "n_jobs", "bootstrap")
    } == {
        "min_samples_leaf": 3,
        "n_jobs": 1,
        "bootstrap": False,
    }
    with pytest.raises(ValueError, match="schema contract"):
        load_bundle(
            store=reader,
            report=report,
            feature_schema=dict(reversed(list(feature_schema.items()))),
        )
    with pytest.raises(ValueError, match="schema contract"):
        load_bundle(
            store=reader,
            report=report,
            feature_schema={**feature_schema, FEATURES[0]: "Float32"},
        )

    # Probe repeated scores and float64 values on both sides of a split's float32 boundary.
    split_node = next(tree for tree in model["trees"] if tree["feature"][0] >= 0)
    feature = split_node["feature"][0]
    threshold = split_node["threshold"][0]
    probes = np.vstack([case.raw, case.raw[:4], np.tile([100.0, 50.0], (7, 1))])
    nearest = np.float32(threshold)
    probes[-7:, feature] = [
        np.nextafter(nearest, np.float32(-np.inf)),
        nearest,
        np.nextafter(nearest, np.float32(np.inf)),
        np.nextafter(threshold, -np.inf),
        threshold,
        np.nextafter(threshold, np.inf),
        threshold,
    ]
    scores = np.asarray(
        risks(model=model, rows=pl.DataFrame(probes, schema=FEATURES, orient="row"))
    )
    expected = learner.predict_proba(probes)[:, 1]
    np.testing.assert_allclose(scores, expected, atol=1e-12, rtol=0)
    assert scores[0] == scores[len(case.raw)]
    # Identical features assigned opposite labels give an explicit cross-class tie.
    tied = scores[
        [0, len(case.raw), int(scores.argmax()), int(scores.argmin())]
    ].tolist()
    assert roc_auc(positives=tied[::2], negatives=tied[1::2]) == roc_auc_score(
        [1, 0, 1, 0], tied
    )

    validation_shard = case.shards[2]["uri"]
    store.allowed_data = {case.inputs["uri"], validation_shard}
    store.reads.clear()
    validation = validate(receipt=case.reserved, report=report, source=report_pin)
    validation_rows = case.parts["validation"]
    assert validation["population"] == population_hash(validation_rows)
    assert (validation["rows"], validation["patients"], validation["positives"]) == (
        50,
        50,
        int(case.y[300:350].sum()),
    )
    assert validation["score"] == pytest.approx(
        roc_auc_score(case.y[300:350], expected[300:350]), abs=1e-12
    )
    assert [uri for uri, _ in store.reads if uri.startswith(ROOT + "/")] == [
        case.inputs["uri"],
        validation_shard,
    ]
    with pytest.raises(ValueError, match="reserved configuration"):
        validate(
            receipt={**case.reserved, "parameters": {**PARAMETERS, "trees": 20}},
            report=report,
            source=report_pin,
        )

    # Intake binds the exact challenger bytes and result digest to the verified run.
    http = Mock()
    binding = case.binding
    job = {
        "name": JOB,
        "state": "PIPELINE_STATE_SUCCEEDED",
        "serviceAccount": binding["runner"],
        "labels": {"ml_project": PROJECT, "ml_binding": binding["revision"]},
        "runtimeConfig": {
            "gcsOutputDirectory": OUTPUT,
            "parameterValues": {
                "inputs_manifest": case.pins["input"],
                "training_parameters": PARAMETERS,
            },
        },
        "jobDetail": {
            "taskDetails": [
                {
                    "outputs": {
                        "challenger": {
                            "artifacts": [
                                {"uri": challenger.uri, "metadata": output_metadata}
                            ]
                        }
                    }
                }
            ]
        },
    }
    http.get.return_value.json.return_value = job
    intake = dict(
        client=store,
        http=http,
        bucket="synthetic-runs",
        name=RESULTS,
        generation="1",
        project="synthetic",
        training_bucket="synthetic-runs",
        results_bucket="verified-results",
    )
    index_path = "verified-training-results/v1/managed-canary.json"
    index_uri = f"gs://verified-results/{index_path}"
    assert ingest.ingest(**intake) == index_uri
    assert ingest.ingest(**intake) == f"/b/verified-results/o/{index_path}"
    assert list(store.objects[index_uri]) == [1]
    assert json.loads(store.objects[index_uri][1])["validation"] == validation
    bad_result = copy.deepcopy(result)
    bad_result["report"]["pipeline_run_ref"] += "-different"
    bad_pin = store.put(result_uri, bad_result)
    with pytest.raises(ValueError, match="does not identify a run"):
        ingest.ingest(**{**intake, "generation": bad_pin["generation"]})

    # Existing evaluator follows the registered member file and dataset day, bypassing model-input shards.
    store.allowed_data = {
        case.pins["receipt"]["uri"],
        case.pins["dataset"]["uri"],
        case.pins["assignment"]["uri"],
        case.members[ROLES[2]]["uri"],
        case.sources[-1]["uri"],
    }
    store.reads.clear()
    evidence = score_challenger.measure(
        report,
        source={**report_pin, "run": JOB, "completedAt": CREATED.isoformat()},
        revision=binding["revision"],
    )
    holdout = case.parts[ROLES[2]]
    assert evidence["proof"]["populationSha256"] == population_hash(holdout)
    assert evidence["rows"] == holdout.height
    assert evidence["scoringId"] == "scoring-v1"
    assert evidence["proof"]["scoringSpec"]["sha256"] == sha(
        scoring_spec_bytes(preprocessing=prep, family="random-forest")
    )
    assert evidence["proof"]["objects"] == objects
    assert evidence["proof"]["artifact"] == bundle_pin
    assert evidence["score"] == pytest.approx(
        roc_auc_score(case.y[350:], expected[350:400]), abs=1e-12
    )
    assert {
        uri for uri, _ in store.reads if uri.startswith(ROOT + "/")
    } == store.allowed_data
    registered_evidence = score_challenger.register.call_args.kwargs["rows"]
    assert registered_evidence["scores"][0]["population_sha256"] == population_digest(
        frame=holdout, features=FEATURES, target=TARGET
    )


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("seed", True),
        ("seed", -1),
        ("seed", 2147483648),
        ("trees", 0),
        ("trees", 257),
        ("trees", 1.5),
        ("trees", "60"),
        ("depth", 0),
        ("depth", 13),
        ("depth", float("nan")),
        ("depth", float("inf")),
        ("unknown", 1),
    ],
)
def test_managed_parameters_are_checked_before_reading(registered, key, value):
    with pytest.raises(ValueError, match="integral seed, trees and depth"):
        fit(registered, parameters={**PARAMETERS, key: value})
    assert registered.store.reads == []
    with pytest.raises(ValueError, match="integral seed, trees and depth"):
        fit(registered, parameters={"trees": 60, "depth": 4})


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ("bad-format", "input manifest format"),
        ("swapped-features", "registered target"),
        ("wrong-assignment", "registered target"),
        ("wrong-strategy", "schema, horizon or assignment"),
        ("audit-mismatch", "published assignment audit"),
        ("overlap", "overlapping partitions"),
        ("bad-horizon", "label windows"),
        ("duplicate-shard", "invalid shard"),
        ("aliased-shard", "invalid shard"),
        ("unknown-role", "invalid shard"),
        ("missing-shard", "Incomplete input manifest"),
        ("missing-object", "NotFound"),
        ("different-generation", "NotFound"),
        ("corrupt-bytes", "Input digest mismatch"),
        ("bad-dtype", "registered schema or row count"),
        ("missing-column", "missing a registered column"),
        ("null-predictor", "nonmissing raw"),
        ("infinite-predictor", "nonmissing raw"),
        ("one-class", "Incomplete binary"),
        ("invalid-label", "Incomplete binary"),
        ("positive-count", "Incomplete binary"),
    ],
)
def test_managed_trainer_rejects_bad_registered_input(registered, change, message):
    case = registered
    store = case.store
    manifest = copy.deepcopy(case.manifest)
    train_entries = [ref for ref in manifest["objects"] if ref["split"] == "training"]
    shard = train_entries[0]
    uri, generation = shard["uri"], int(shard["generation"])

    if change == "bad-format":
        manifest["format"] = "other"
    elif change == "swapped-features":
        manifest["features"].reverse()
    elif change == "wrong-assignment":
        bad_assignment = {
            **case.assignment_doc,
            "dataset": {**manifest["dataset"], "generation": "999"},
        }
        manifest["assignment"] = store.put(
            manifest["assignment"]["uri"], bad_assignment
        )
    elif change == "wrong-strategy":
        manifest["strategy"] = "time"
    elif change == "audit-mismatch":
        manifest["audit"]["counts"]["training"]["positives"] += 1
    elif change == "overlap":
        manifest["audit"]["row_key_overlap"] = 1
    elif change == "bad-horizon":
        dataset_pin = manifest["dataset"]
        dataset = json.loads(store.objects[dataset_pin["uri"]][1])
        manifest["dataset"] = store.put(
            dataset_pin["uri"], {**dataset, "prediction_horizon_days": 30}
        )
        manifest["assignment"] = store.put(
            manifest["assignment"]["uri"],
            {**case.assignment_doc, "dataset": manifest["dataset"]},
        )
    elif change == "duplicate-shard":
        manifest["objects"].append(shard)
    elif change == "aliased-shard":
        manifest["objects"].append(
            {**shard, "uri": uri.removesuffix(".parquet") + "-alias.parquet"}
        )
    elif change == "unknown-role":
        shard["split"] = "tune"
    elif change == "missing-shard":
        manifest["objects"].remove(shard)
    elif change == "missing-object":
        del store.objects[uri]
    elif change == "different-generation":
        store.put(uri, store.objects[uri].pop(generation))
        shard["generation"] = "999"
    elif change == "corrupt-bytes":
        store.objects[uri][generation] = b"invalid parquet"
    elif change == "one-class":
        for ref in train_entries:
            rows = pl.read_parquet(io.BytesIO(store.objects[ref["uri"]][1]))
            ref.update(
                store.put(
                    ref["uri"],
                    parquet(rows.with_columns(pl.lit(0, dtype=pl.Int8).alias(TARGET))),
                )
            )
    elif change == "missing-column":
        rows = pl.read_parquet(io.BytesIO(store.objects[uri][generation])).drop(
            FEATURES[0]
        )
        shard.update(store.put(uri, parquet(rows)))
    else:
        rows = pl.read_parquet(io.BytesIO(store.objects[uri][generation]))
        mutation = {
            "bad-dtype": pl.col(FEATURES[0]).cast(pl.String),
            "null-predictor": pl.lit(None, dtype=pl.Float64).alias(FEATURES[0]),
            "infinite-predictor": pl.lit(float("inf")).alias(FEATURES[0]),
            "invalid-label": pl.lit(2, dtype=pl.Int8).alias(TARGET),
            "positive-count": (1 - pl.col(TARGET)).cast(pl.Int8).alias(TARGET),
        }[change]
        shard.update(store.put(uri, parquet(rows.with_columns(mutation))))
    case.inputs = store.put(case.inputs["uri"], manifest)
    if message == "NotFound":
        with pytest.raises(NotFound):
            fit(case)
    else:
        with pytest.raises(ValueError, match=message):
            fit(case)
    assert not Path(case.files["model"].path).exists()


def test_pinned_shard_survives_a_new_latest_generation(registered):
    case = registered
    shard = case.shards[0]
    newer = case.store.put(shard["uri"], b"unrelated bytes")
    assert newer["generation"] != shard["generation"]
    fit(case)
    assert (shard["uri"], int(shard["generation"])) in case.store.reads
    assert (shard["uri"], int(newer["generation"])) not in case.store.reads


def test_managed_fit_leaves_exclusions_unread(registered):
    case = registered
    assignment = copy.deepcopy(case.assignment_doc)
    manifest = copy.deepcopy(case.manifest)
    exclusion = {
        "excluded_rows": 1,
        "exclusions": [{"reason": "pending_label", "len": 1}],
    }
    assignment["audit"].update(exclusion)
    manifest["audit"].update(exclusion)
    manifest["assignment"] = case.store.put(manifest["assignment"]["uri"], assignment)
    uri = f"{ROOT}/model_inputs/assignment_version={assignment['id']}/split=excluded/part.parquet"
    manifest["objects"].append(
        {**case.store.put(uri, b"must stay unread"), "rows": 1, "split": "excluded"}
    )
    case.inputs = case.store.put(case.inputs["uri"], manifest)
    assert fit(case)["training_metrics"]["rows"] == case.parts["training"].height


def test_managed_export_rejects_fitted_transforms(registered, factory, monkeypatch):
    from sklearn.pipeline import make_pipeline
    from sklearn.preprocessing import StandardScaler

    x, y = registered.raw, registered.y
    scaled = make_pipeline(
        StandardScaler(),
        factory.binary_forest(seed=42, trees=60, depth=4, bootstrap=False),
    ).fit(x[:300], y[:300])
    with_transforms = scaled.predict_proba(x[300:])[:, 1]
    stripped = scaled.steps[-1][1].predict_proba(x[300:])[:, 1]
    assert not np.allclose(with_transforms, stripped, atol=1e-12, rtol=0)
    assert roc_auc_score(y[300:], with_transforms) > roc_auc_score(y[300:], stripped)
    monkeypatch.setattr(factory, "binary_forest", Mock(return_value=scaled))
    with pytest.raises(ValueError, match="unfitted bare RandomForestClassifier"):
        fit(registered)


def test_managed_fails_closed_without_factory_or_revision(
    registered, factory, monkeypatch
):
    monkeypatch.delenv("HEALTHPIPE_GIT_COMMIT")
    with pytest.raises(ValueError, match="source revision"):
        fit(registered)
    monkeypatch.setitem(sys.modules, "healthpipe.forest", None)
    with pytest.raises(ModuleNotFoundError, match="healthpipe.forest"):
        fit(registered)
