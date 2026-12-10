import json
from datetime import date
from pathlib import Path

import polars as pl
import pytest
from cohort import (
    FEATURES,
    KEY,
    ROLES,
    STRATEGIES,
    TARGET,
    assign,
    audit,
    merge_day,
    parquet,
    patient_map,
    synthetic,
    validate,
    windows,
)
from manage import (
    build_release,
    ingest,
    load_input_list,
    materialize,
    publish_inputs,
    resolve_input_list,
)
from objects import sha

POLICY = json.loads(Path(__file__).with_name("holdout-v1.json").read_text())
MAY, SEP, OCT, END, WATERMARK = map(
    date.fromisoformat,
    ["2026-05-01", "2026-09-30", "2026-10-01", "2026-10-31", "2026-11-30"],
)


class MemoryObjects:
    root = "gs://unit-test/cohort"

    def __init__(self):
        self.objects = {}

    def put(self, key, payload):
        uri = self.root + "/" + key
        existing = self.objects.setdefault(uri, payload)
        assert existing == payload, "Attempted mutation of an existing object"
        return {
            "uri": uri,
            "sha256": sha(payload),
            "generation": "1",
            "created_at": "2026-12-04T00:00:00Z",
        }

    def get(self, ref):
        payload = self.objects[ref["uri"]]
        assert ref["generation"] == "1" and sha(payload) == ref["sha256"]
        return payload


@pytest.fixture(scope="module")
def cohort():
    return synthetic(MAY, END, 256, WATERMARK)


def test_generator_preserves_patient_history_across_deliveries(cohort):
    batch = synthetic(OCT, END, 256, WATERMARK)
    assert cohort.filter(pl.col("prediction_date") >= OCT).equals(batch)
    assert not cohort.select(KEY).is_duplicated().any()
    assert cohort["prediction_date"].n_unique() == 184
    assert TARGET not in FEATURES and not set(KEY).intersection(FEATURES)


def test_mutually_exclusive_splits_and_reasoned_exclusions(cohort):
    patients = patient_map(cohort, POLICY)
    for strategy in STRATEGIES:
        membership = assign(cohort, patients, POLICY, strategy)
        report = audit(cohort, membership, POLICY, strategy)
        assert (
            sum(s["rows"] for s in report["counts"].values()) + report["excluded_rows"]
            == cohort.height
        )
        assert report["row_key_overlap"] == 0
        assert any(report["shared_patients"].values()) == (strategy == "time")
        assert any(report["shared_prediction_dates"].values()) == (
            strategy == "patient"
        )
        if strategy == "patient_time":
            assert {x["reason"] for x in report["exclusions"]} == {
                "outside_windows",
                "patient_window_mismatch",
            }


def test_corruption_blocks_registration_or_assignment(cohort):
    validate(cohort, WATERMARK)
    with pytest.raises(ValueError, match="one row"):
        validate(pl.concat([cohort, cohort.head(1)]), WATERMARK)
    with pytest.raises(ValueError, match="cutoff"):
        validate(
            cohort.with_columns(feature_cutoff_date=pl.col("prediction_date")),
            WATERMARK,
        )
    with pytest.raises(ValueError, match="maturity"):
        validate(cohort, END)
    with pytest.raises(ValueError, match="mature"):
        windows(
            {
                **POLICY,
                "windows": {
                    **POLICY["windows"],
                    "validation": ["2026-07-01", "2026-08-31"],
                },
            }
        )
    members = assign(cohort, patient_map(cohort, POLICY), POLICY, "patient")
    tampered = members.with_row_index().with_columns(
        split=pl.when(pl.col("index") == 0)
        .then(pl.lit("training" if members["split"][0] != "training" else "validation"))
        .otherwise(pl.col("split"))
    )
    with pytest.raises(ValueError, match="Patient leakage"):
        audit(cohort, tampered, POLICY, "patient")


def test_pending_labels_are_excluded_and_can_be_backfilled():
    pending = synthetic(OCT, END, 128, END)
    complete = synthetic(OCT, END, 128, WATERMARK)
    validate(pending, END)
    m = assign(pending, patient_map(pending, POLICY), POLICY, "patient")
    assert (
        m.filter(pl.col("reason") == "pending_label").height
        == pending[TARGET].null_count()
        > 0
    )
    assert merge_day(pending, complete, False).equals(complete)
    edited = complete.with_columns(age_years=pl.col("age_years") + 1)
    with pytest.raises(ValueError, match="conflicting"):
        merge_day(complete, edited, False)
    assert merge_day(complete, edited, True).equals(edited)


def test_incremental_snapshots_replay_and_materialization():
    store = MemoryObjects()
    first = synthetic(MAY, SEP, 128, WATERMARK)
    more = synthetic(OCT, END, 160, WATERMARK)
    p1 = ingest(store, first, [], WATERMARK, None, False)
    parent_bytes = store.get(p1)
    p2 = ingest(store, more, [], WATERMARK, p1, False)
    assert p2 != p1 and store.get(p1) == parent_bytes
    ds = json.loads(store.get(p2))
    assert ds["objects"][:153] == json.loads(parent_bytes)["objects"]
    assert ds["profile"]["patients"] == 160
    assert ingest(store, more, [], WATERMARK, p2, False) == p2
    new_map = patient_map(pl.concat([first, more]), POLICY)
    old_map = patient_map(first, POLICY)
    assert (
        new_map.join(old_map, on="patient_id", suffix="_old")
        .filter(pl.col("patient_role") != pl.col("patient_role_old"))
        .is_empty()
    )
    release = build_release(store, p2, POLICY)
    model_inputs = publish_inputs(store, release, "patient_time")
    assert len(model_inputs["objects"]) == 4
    assert (
        model_inputs["audit"]["counts"] == release["assignments"][2]["audit"]["counts"]
    )
    for r in ROLES:
        result = materialize(store, release, "patient_time", r)
        assert result.height == release["assignments"][2]["audit"]["counts"][r]["rows"]
        assert not result[TARGET].null_count()
    patch = more.head(1).with_columns(age_years=pl.col("age_years") + 1)
    p3 = ingest(store, patch, [], WATERMARK, p2, True)
    revised = json.loads(store.get(p3))
    assert (
        len({f["uri"] for f in revised["objects"]} - {f["uri"] for f in ds["objects"]})
        == 1
    )
    assert revised["parent"] == p2
    assert json.loads(store.get(p2)) == ds


def test_relocation_recovers_after_leaf_copy_and_replays_the_same_receipts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, cohort: pl.DataFrame
) -> None:
    import relocate

    source, destination = MemoryObjects(), MemoryObjects()
    destination.root = "gs://new-data/hospitalization-30d"
    snapshot = ingest(source, cohort, [], WATERMARK, None, False)
    receipt = build_release(source, snapshot, POLICY)
    inputs = publish_inputs(source, receipt, "patient_time")
    bundled = tmp_path / "public/datasets"
    registered = tmp_path / "data/registered"
    binding = tmp_path / "infra"
    for directory in (bundled, registered, binding):
        directory.mkdir(parents=True)
    (bundled / "patient-observations.json").write_text(json.dumps(receipt))
    (registered / "model-inputs.json").write_text(json.dumps(inputs))
    (binding / "stage-bindings.json").write_text(
        json.dumps(
            {
                "bindings": {
                    "dev-shared": {"project": "source"},
                    "qa-standalone": {"dataBucket": "new-data", "project": "new"},
                }
            }
        )
    )
    monkeypatch.setattr(relocate, "APP", tmp_path)
    monkeypatch.setattr(
        relocate.GcsStore,
        "open",
        lambda *, project, root: source if root == source.root else destination,
    )
    put = destination.put

    def interrupted(name: str, data: bytes) -> dict:
        if name.startswith("datasets/"):
            raise ConnectionError("publication interrupted")
        return put(name, data)

    monkeypatch.setattr(destination, "put", interrupted)
    with pytest.raises(ConnectionError, match="publication interrupted"):
        relocate.relocate(stage="qa", days=30)
    assert destination.objects and not (bundled / "qa").exists()
    monkeypatch.setattr(destination, "put", put)
    relocate.relocate(stage="qa", days=30)
    published = (bundled / "qa/patient-observations.json").read_bytes()
    inventory = dict(destination.objects)
    relocate.relocate(stage="qa", days=30)
    assert destination.objects == inventory
    assert (bundled / "qa/patient-observations.json").read_bytes() == published


def test_input_dates_pin_only_requested_gcs_partitions_and_fail_on_missing_days(cohort):
    class Blob:
        def __init__(self, day):
            self.name = f"incoming/event_date={day}/rows.parquet"
            self.generation = 57
            self.payload = parquet(cohort.filter(pl.col("prediction_date") == day))

        def download_as_bytes(self, *, if_generation_match, timeout):
            assert if_generation_match == self.generation
            return self.payload

        def reload(self):
            pass

    class Bucket:
        def __init__(self):
            self.prefixes = []
            self.objects = [Blob(date(2026, 10, n)) for n in (1, 2, 9)]

        def list_blobs(self, *, prefix):
            self.prefixes.append(prefix)
            return [b for b in self.objects if b.name.startswith(prefix)]

        def blob(self, name, *, generation):
            blob = next(b for b in self.objects if b.name == name)
            assert generation == blob.generation
            return blob

    class Client:
        def __init__(self):
            self.source = Bucket()

        def bucket(self, name):
            assert name == "test-source"
            return self.source

    client = Client()
    base = "gs://test-source/incoming"
    selection = {"base_uri": base, "dates": ["2026-10-09", "2026-10-01", "2026-10-01"]}
    frame, refs = load_input_list(selection, client)
    assert client.source.prefixes == [
        "incoming/event_date=2026-10-01/",
        "incoming/event_date=2026-10-09/",
    ]
    assert sorted(frame["prediction_date"].unique()) == [
        date(2026, 10, 1),
        date(2026, 10, 9),
    ]
    assert all(r["generation"] == "57" and len(r["sha256"]) == 64 for r in refs)
    exact_frame, exact_refs = load_input_list(
        {"paths": [refs[1]["uri"] + "#57", refs[0]["uri"] + "#57"]}, client
    )
    assert exact_frame.equals(frame) and exact_refs == refs
    store = MemoryObjects()
    receipt = ingest(store, frame, refs, WATERMARK, None, False)
    manifest = json.loads(store.get(receipt))
    assert manifest["batch"] == refs
    assert [f["event_date"] for f in manifest["objects"]] == [
        "2026-10-01",
        "2026-10-09",
    ]
    assert ingest(store, frame, refs, WATERMARK, receipt, False) == receipt
    with pytest.raises(ValueError, match="No Parquet files in .*2026-10-03"):
        load_input_list(
            {"base_uri": base, "dates": ["2026-10-01", "2026-10-03"]}, client
        )
    for invalid in ["2026-02-29", "20261001", "../"]:
        with pytest.raises(ValueError, match="calendar date"):
            resolve_input_list({"base_uri": base, "dates": [invalid]})
    with pytest.raises(ValueError, match="wildcards"):
        resolve_input_list({"paths": [base + "/*.parquet"]})
    client.source.objects[0].name = "incoming/event_date=2026-10-13/rows.parquet"
    with pytest.raises(ValueError, match="Expected only prediction_date"):
        load_input_list({"base_uri": base, "dates": ["2026-10-13"]}, client)


def test_monthly_roll_preserves_definition_and_pinned_history():
    from monthly_snapshots import advance_month

    store = MemoryObjects()
    november = date(2026, 11, 1)
    through = date(2026, 12, 30)
    original = ingest(
        store, synthetic(MAY, END, 256, WATERMARK), [], WATERMARK, None, False
    )
    parent = build_release(store, original, POLICY)
    batch = synthetic(november, date(2026, 11, 30), 256, through)
    source = {"file": "november.parquet"}
    result = advance_month(store, parent, batch, source, through)
    snapshot = result["snapshot"]
    assert snapshot["dataset_definition_version"] == 1
    assert snapshot["profile"]["start"] == "2026-06-01"
    assert snapshot["profile"]["end"] == "2026-11-30"
    assert snapshot["parent"] == original
    assert snapshot["objects"][:-30] == parent["snapshot"]["objects"][31:]
    assert result["policy"]["windows"]["held_out_evaluation"] == [
        "2026-11-01",
        "2026-11-30",
    ]
    assert json.loads(store.get(original)) == parent["snapshot"]
    assert (
        advance_month(store, parent, batch, source, through)["dataset"]
        == result["dataset"]
    )
    with pytest.raises(ValueError, match="complete delivery"):
        advance_month(
            store,
            parent,
            batch.filter(pl.col("prediction_date") != november),
            source,
            through,
        )


def test_daily_and_irregular_deliveries_share_the_window_and_accept_late_labels(cohort):
    from datetime import timedelta

    from cohort import parquet
    from delivery_snapshots import advance_delivery

    store = MemoryObjects()
    original = ingest(store, cohort, [], WATERMARK, None, False)
    parent = build_release(store, original, POLICY)
    first = date(2026, 11, 1)

    def delivery(parent, frame, folder, through):
        source = store.put(f"{folder}/observations.parquet", parquet(frame))
        marker = {"objects": [source], "labels_through": str(through)}
        return advance_delivery(store, parent, marker, folder)

    daily = synthetic(first, first, 256, WATERMARK)
    one = delivery(parent, daily, "incoming/batch=day1", WATERMARK)
    assert one["snapshot"]["profile"]["start"] == "2026-05-02"
    assert one["snapshot"]["profile"]["end"] == "2026-11-01"
    assert one["snapshot"]["profile"]["unknown_labels"] > 0
    assert (
        one["dataset"]
        == delivery(one, daily, "incoming/batch=day1", WATERMARK)["dataset"]
    )
    late = synthetic(first, first, 256, date(2026, 12, 1))
    revised = delivery(one, late, "incoming/batch=backfill", date(2026, 12, 1))
    assert revised["snapshot"]["profile"]["unknown_labels"] == 0
    assert revised["dataset"] != one["dataset"]
    sparse = synthetic(
        first + timedelta(days=3), first + timedelta(days=6), 256, WATERMARK
    )
    sparse = sparse.filter(pl.col("prediction_date") != first + timedelta(days=4))
    result = delivery(revised, sparse, "incoming/batch=irregular", WATERMARK)
    assert result["snapshot"]["labels_through"] == "2026-12-01"
    assert result["snapshot"]["profile"]["end"] == "2026-11-07"
    assert result["snapshot"]["parent"] == revised["dataset"]


def test_ready_marker_log_replays_across_workers_and_skips_invalid_batches(monkeypatch):
    from fnmatch import fnmatchcase
    from types import SimpleNamespace

    import delivery_snapshots as worker

    blobs = {}

    class Blob:
        def __init__(self, name):
            self.name = name
            self.metadata = {}
            self.generation = 1
            self.time_created = len(blobs)

        def download_as_bytes(self, if_generation_match):
            assert if_generation_match == self.generation
            return self.payload

        def upload_from_string(self, payload, if_generation_match, content_type):
            assert if_generation_match == 0
            if self.name in blobs:
                raise worker.PreconditionFailed("Already exists")
            self.payload = payload
            blobs[self.name] = self

    def list_blobs(prefix, match_glob="*"):
        return [
            blob
            for name, blob in blobs.items()
            if name.startswith(prefix) and fnmatchcase(name, match_glob)
        ]

    store = SimpleNamespace(
        prefix="root", bucket=SimpleNamespace(list_blobs=list_blobs, blob=Blob)
    )

    def deliver(store, parent, marker, folder):
        if "id" not in marker:
            raise ValueError("Missing input")
        return {"history": [*parent["history"], marker["id"]]}

    monkeypatch.setattr(worker, "advance_delivery", deliver)
    for folder, marker in [
        ("day", {"id": "first"}),
        ("invalid", {}),
        ("week", {"id": "second"}),
    ]:
        Blob(f"root/incoming/batch={folder}/ready.json").upload_from_string(
            json.dumps(marker).encode(), 0, "application/json"
        )
    head = {"history": []}
    page = worker.sync(store, head, 0)
    assert page["next"] == 2
    assert "invalid/ready.json" in page["error"]
    assert page["receipts"][-1]["history"] == ["first", "second"]
    assert worker.sync(store, head, 2)["receipts"] == []
    Blob("root/incoming/batch=late/ready.json").upload_from_string(
        b'{"id":"late"}', 0, "application/json"
    )
    assert worker.sync(store, head, 2)["receipts"] == [
        {"history": ["first", "second", "late"]}
    ]


def test_horizons_share_features_use_cumulative_admissions_and_exclude_immature_labels():
    start, end, through = date(2026, 5, 1), date(2026, 8, 31), date(2026, 9, 30)
    cohorts = {h: synthetic(start, end, 128, through, horizon=h) for h in (30, 60, 90)}
    for h, rows in cohorts.items():
        validate(rows, through, horizon=h)
        assert rows.select(KEY + FEATURES).equals(cohorts[30].select(KEY + FEATURES))
        assert rows.filter(
            pl.col(f"hospitalized_{h}d").is_null()
            != (pl.col("label_available_date") > through)
        ).is_empty()
    labels = pl.DataFrame(
        {str(h): rows[f"hospitalized_{h}d"] for h, rows in cohorts.items()}
    ).drop_nulls()
    assert labels.filter(
        (pl.col("30") > pl.col("60")) | (pl.col("60") > pl.col("90"))
    ).is_empty()
    assert labels.filter(
        (pl.col("30") < pl.col("60")) & (pl.col("60") == pl.col("90"))
    ).height
    assert labels.filter(pl.col("60") < pl.col("90")).height
    policy = json.loads((Path(__file__).parent / "holdout-v1.json").read_bytes())
    with pytest.raises(ValueError, match="mature"):
        windows({**policy, "prediction_horizon_days": 90})


def test_create_dataset_then_define_versioned_patient_holdout(cohort):
    from prepare_dataset import create_snapshot, publish_holdout

    store = MemoryObjects()
    ref = ingest(store, cohort, [], WATERMARK, None, False)
    base = build_release(store, ref, POLICY)
    subset = create_snapshot(store, base, "October patients", "2026-10-01", "2026-10-07")
    assert subset["assignments"] == []
    assert subset["dataset"] != base["dataset"]
    assert subset["snapshot"]["source_snapshot"] == ref
    assert all(f in base["snapshot"]["objects"] for f in subset["snapshot"]["objects"])
    assert subset["snapshot"]["profile"]["days"] == 7
    retry = create_snapshot(store, base, "October patients", "2026-10-01", "2026-10-07")
    assert retry == subset
    result = publish_holdout(store, base, subset["dataset"], validation=1500, held=2000)
    assert result["dataset"] == subset["dataset"]
    assert [a["method"] for a in result["assignments"]] == ["patient"]
    assert result["policy"]["training_basis_points"] == 6500
    audit = result["assignments"][0]["audit"]
    assert all(n == 0 for n in audit["shared_patients"].values())
    roles = {
        role: set(materialize(store, result, "patient", role)["patient_id"])
        for role in ROLES
    }
    assert roles["held_out_evaluation"].isdisjoint(roles["training"] | roles["validation"])
    assert sum(len(s) for s in roles.values()) == subset["snapshot"]["profile"]["patients"]
    assert publish_holdout(store, base, subset["dataset"], validation=1500, held=2000) == result
    assert json.loads(store.get(subset["registration"]))["assignments"] == []


def test_promote_winning_snapshot_and_split_through_qa_to_prod(cohort):
    from prepare_dataset import create_snapshot, publish_holdout
    from promote_release import promote

    dev, qa, prod = (MemoryObjects() for _ in range(3))
    qa.root = "gs://qa/cohort"
    prod.root = "gs://prod/cohort"
    base = build_release(dev, ingest(dev, cohort, [], WATERMARK, None, False), POLICY)
    subset = create_snapshot(dev, base, "October", "2026-10-01", "2026-10-07")
    receipt = publish_holdout(dev, base, subset["dataset"], validation=1500, held=2000)
    dataset, split = receipt["dataset"], receipt["assignments"][0]["manifest"]
    original_split = json.loads(dev.get(split))
    for origin, destination in [(dev, qa), (qa, prod)]:
        raw = origin.get(split)
        training = {
            "dataset_version_id": "gcs-dataset-" + dataset["sha256"],
            "snapshot_manifest_uri": dataset["uri"],
            "snapshot_manifest_generation": dataset["generation"],
            "split_version_id": "gcs-split-" + json.loads(raw)["id"],
            "split_manifest_uri": split["uri"],
            "split_manifest_generation": split["generation"],
        }
        with pytest.raises(ValueError, match="differ"):
            promote(origin, destination, {**training, "snapshot_manifest_generation": "2"}, raw)
        pins = promote(origin, destination, training, raw)
        assert pins == promote(origin, destination, training, raw)
        dataset, split = pins["dataset"], pins["split"]
        local = json.loads(destination.get(dataset))
        assert local["source_snapshot"]["uri"].startswith(destination.root + "/")
        assert [r["sha256"] for r in local["objects"]] == [
            r["sha256"] for r in subset["snapshot"]["objects"]
        ]
        membership = json.loads(destination.get(split))
        assert membership["dataset"]["uri"] == dataset["uri"]
        assert membership["audit"] == original_split["audit"]
        assert [(r["split"], r["sha256"]) for r in membership["objects"]] == [
            (r["split"], r["sha256"]) for r in original_split["objects"]
        ]


def test_each_stage_receives_training_inputs_that_reproduce_dev_rows(cohort):
    from manage import materialize
    from prepare_dataset import create_snapshot, publish_holdout
    from promote_release import promote

    dev, qa, prod = (MemoryObjects() for _ in range(3))
    qa.root, prod.root = "gs://qa/cohort", "gs://prod/cohort"
    base = build_release(dev, ingest(dev, cohort, [], WATERMARK, None, False), POLICY)
    subset = create_snapshot(dev, base, "October", "2026-10-01", "2026-10-07")
    receipt = publish_holdout(dev, base, subset["dataset"], validation=1500, held=2000)
    method = receipt["assignments"][0]["method"]
    inputs = publish_inputs(dev, receipt, method)
    expected = {
        role: materialize(dev, receipt, method, role)
        for role in ("training", "held_out_evaluation")
    }
    dataset, split = receipt["dataset"], receipt["assignments"][0]["manifest"]
    registration, input_pin = receipt["registration"], inputs["manifest"]
    for origin, destination in [(dev, qa), (qa, prod)]:
        raw = origin.get(split)
        training = {
            "dataset_version_id": "gcs-dataset-" + dataset["sha256"],
            "snapshot_manifest_uri": dataset["uri"],
            "snapshot_manifest_generation": dataset["generation"],
            "split_version_id": "gcs-split-" + json.loads(raw)["id"],
            "split_manifest_uri": split["uri"],
            "split_manifest_generation": split["generation"],
        }
        pins = promote(origin, destination, training, raw, registration, input_pin)
        assert pins == promote(origin, destination, training, raw, registration, input_pin)
        manifest = json.loads(destination.get(pins["input"]))
        assert manifest["dataset"]["uri"] == pins["dataset"]["uri"]
        assert manifest["assignment"]["uri"] == pins["split"]["uri"]
        assert all(o["uri"].startswith(destination.root + "/") for o in manifest["objects"])
        for o in manifest["objects"]:
            destination.get(o)
        local = {"registration": pins["registration"]}
        for role, rows in expected.items():
            assert materialize(destination, local, method, role).equals(rows)
        dataset, split = pins["dataset"], pins["split"]
        registration, input_pin = pins["registration"], pins["input"]
    with pytest.raises(ValueError, match="differ"):
        promote(dev, MemoryObjects(), training, prod.get(split), receipt["registration"], inputs["manifest"])


def test_new_horizon_publication_binds_and_replays_without_mutating_existing_projects(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = Path(__file__).resolve().parents[1]
    monkeypatch.syspath_prepend(str(app))
    from infra.platform.bindings import configure_project
    from routing import target_contract

    project = "hospitalization-7d"
    store = MemoryObjects()
    store.root = f"gs://test-data/{project}"
    rows = synthetic(MAY, END, 256, WATERMARK, horizon=7)
    snapshot = ingest(store, rows, [], WATERMARK, None, False, horizon=7)
    release = build_release(store, snapshot, {**POLICY, "prediction_horizon_days": 7})
    inputs = publish_inputs(store, release, "patient_time")
    public = tmp_path / "public"
    directory = public / "datasets/dev/projects" / project
    directory.mkdir(parents=True)
    (directory / "registration.json").write_text(json.dumps(release))
    input_path = directory / "model-inputs.json"
    input_path.write_text(json.dumps(inputs))
    registry = tmp_path / "stage-bindings.json"
    original = {
        "active": {"dev": "dev-standalone"},
        "bindings": {"dev-standalone": {"dataBucket": "test-data", "revision": "before", "horizons": {"old": {}}}},
    }
    registry.write_text(json.dumps(original))
    args = {"project": project, "stage": "dev", "registry": registry, "public": public}
    checked = configure_project(**args, apply=False)
    assert checked["scoringSpecs"] == json.loads((app / "infra/hospitalization-auc-specs.json").read_bytes())
    assert json.loads(registry.read_bytes()) == original
    assert target_contract(project=project, inputs=checked) == ("hospitalized_7d", 7)
    first = configure_project(**args, apply=True)
    installed = json.loads(registry.read_bytes())
    assert installed["bindings"]["dev-standalone"]["horizons"] == {"old": {}, project: checked}
    assert installed["archive"]["before"] == original["bindings"]["dev-standalone"]
    assert configure_project(**args, apply=True) == first
    assert json.loads(registry.read_bytes()) == installed

    from copy import deepcopy
    from objects import document

    for key in ("generation", "sha256"):
        malformed = deepcopy(inputs)
        del malformed["objects"][0][key]
        malformed["manifest"]["sha256"] = sha(document({k: v for k, v in malformed.items() if k != "manifest"}))
        input_path.write_text(json.dumps(malformed))
        with pytest.raises(ValueError, match="generation and SHA-256 pin"):
            configure_project(**args, apply=True)
        assert json.loads(registry.read_bytes()) == installed

    input_path.write_text(json.dumps(inputs))
    broken = deepcopy(release)
    del broken["snapshot"]["objects"][0]["sha256"]
    (directory / "registration.json").write_text(json.dumps(broken))
    with pytest.raises(ValueError, match="snapshot.objects.0.sha256"):
        configure_project(**args, apply=False)

    broken = deepcopy(release)
    del broken["assignments"][2]["manifest"]["generation"]
    (directory / "registration.json").write_text(json.dumps(broken))
    with pytest.raises(ValueError, match="assignments.2.manifest.generation"):
        configure_project(**args, apply=False)
    (directory / "registration.json").write_text(json.dumps(release))

    for reserved in ("projects", "families", "constructor"):
        with pytest.raises(ValueError, match="reserved model project ID"):
            configure_project(**{**args, "project": reserved}, apply=True)
    inputs["target"] = "other_outcome"
    input_path.write_text(json.dumps(inputs))
    with pytest.raises(ValueError, match="split contract"):
        configure_project(**args, apply=True)
    assert json.loads(registry.read_bytes()) == installed


def test_onboard_stages_checks_and_applies_and_leaves_nothing_behind_on_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = Path(__file__).resolve().parents[1]
    monkeypatch.syspath_prepend(str(app))
    from infra.platform.bindings import onboard_project

    project = "hospitalization-14d"
    store = MemoryObjects()
    store.root = f"gs://test-data/{project}"
    rows = synthetic(MAY, END, 256, WATERMARK, horizon=14)
    snapshot = ingest(store, rows, [], WATERMARK, None, False, horizon=14)
    release = build_release(store, snapshot, {**POLICY, "prediction_horizon_days": 14})
    inputs = publish_inputs(store, release, "patient_time")
    downloads = tmp_path / "downloads"
    downloads.mkdir()
    registration, model_inputs = downloads / "receipt.json", downloads / "inputs.json"
    registration.write_text(json.dumps(release))
    public = tmp_path / "public"
    registry = tmp_path / "stage-bindings.json"
    original = {
        "active": {"dev": "dev-standalone"},
        "bindings": {"dev-standalone": {"dataBucket": "test-data", "revision": "before", "horizons": {}}},
    }
    registry.write_text(json.dumps(original))
    args = {"project": project, "stage": "dev", "registry": registry, "public": public,
            "registration": registration, "model_inputs": model_inputs}
    directory = public / "datasets/dev/projects" / project

    # A broken publication is rejected and the staged files are removed again.
    broken = json.loads(json.dumps(inputs))
    broken["target"] = "other_outcome"
    model_inputs.write_text(json.dumps(broken))
    with pytest.raises(ValueError):
        onboard_project(**args)
    assert not directory.exists()
    assert json.loads(registry.read_bytes()) == original

    model_inputs.write_text(json.dumps(inputs))
    result = onboard_project(**args)
    assert result["target"] == "hospitalized_14d" and result["horizon"] == 14
    assert sorted(Path(p).name for p in result["staged"]) == ["model-inputs.json", "registration.json"]
    assert project in json.loads(registry.read_bytes())["bindings"]["dev-standalone"]["horizons"]
    assert json.loads((directory / "registration.json").read_bytes()) == release
    # Re-running with the same files is a no-op; different content is never overwritten.
    again = onboard_project(**args)
    assert again["staged"] == [] and again["revision"] == result["revision"]
    registration.write_text(json.dumps({**release, "note": "changed"}))
    with pytest.raises(ValueError, match="already exists with different content"):
        onboard_project(**args)
    assert json.loads((directory / "registration.json").read_bytes()) == release
