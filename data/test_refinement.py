import json
from datetime import date
from pathlib import Path

import polars as pl
import pytest
import source_data
from jsonschema import Draft202012Validator
from population import population_digest
from registration import snapshot_rows
from score_challenger import roc_auc

from infra.platform.select_binding import select

APP = Path(__file__).resolve().parents[1]


def test_dev_receipt_marker_follows_configured_publication(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    catalog = tmp_path / "public" / "datasets"
    (catalog / "dev").mkdir(parents=True)
    name = "patient-observations-60d.json"
    for relative in (name, "dev/" + name):
        (catalog / relative).write_bytes(
            (APP / "public/datasets" / relative).read_bytes()
        )
    (catalog / "patient-observations-copy.json").write_bytes(
        (catalog / name).read_bytes()
    )
    registry_path = tmp_path / "infra" / "stage-bindings.json"
    registry_path.parent.mkdir()
    registry = json.loads((APP / "infra/stage-bindings.json").read_text())
    monkeypatch.setattr(source_data, "RECEIPTS", catalog)

    def marked() -> list[str]:
        return [
            s["receipt"]
            for s in source_data.published_snapshots()
            if s["activeDevInput"]
        ]

    for selector, relative in (("dev-shared", name), ("dev-standalone", "dev/" + name)):
        registry["active"]["dev"] = selector
        registry_path.write_text(json.dumps(registry))
        assert marked() == [relative]

    path = catalog / "dev" / name
    for key, field in (
        ("registration", "generation"),
        ("registration", "sha256"),
        ("dataset", "uri"),
        ("split", "generation"),
    ):
        receipt = json.loads((APP / "public/datasets/dev" / name).read_bytes())
        ref = (
            next(
                s["manifest"]
                for s in receipt["assignments"]
                if s["method"] == "patient_time"
            )
            if key == "split"
            else receipt[key]
        )
        ref[field] = "other"
        path.write_text(json.dumps(receipt))
        assert marked() == []


def test_population_digest_preserves_ordered_features_labels_and_patient_days() -> None:
    frame = pl.DataFrame(
        {
            "patient_id": ["p2", "p1"],
            "prediction_date": [date(2026, 8, 20)] * 2,
            "outcome": [0, 1],
            "a": [0.0, 3.0],
            "b": [1.0, 2.0],
        }
    )

    def checksum(data: pl.DataFrame) -> str:
        return population_digest(frame=data, features=["a", "b"], target="outcome")

    original = checksum(frame)
    assert checksum(frame.reverse()) == original
    for column in ["outcome", "a"]:
        assert checksum(frame.with_columns(pl.col(column) + 1)) != original
    assert (
        checksum(frame.with_columns(pl.lit("different").alias("patient_id")))
        != original
    )
    assert (
        population_digest(frame=frame, features=["b", "a"], target="outcome")
        != original
    )
    assert roc_auc(positives=[0.5, 1.0], negatives=[0, 0.5]) == pytest.approx(0.875)
    with pytest.raises(ValueError, match="both observed classes"):
        roc_auc(positives=[], negatives=[0.5])


@pytest.mark.parametrize(
    ("days", "rows", "patients", "positives"),
    [(30, 1340, 80, 186), (60, 81, 62, 25), (90, 81, 62, 32)],
)
def test_all_staged_catalogs_match_the_original_holdout(
    days: int, rows: int, patients: int, positives: int
) -> None:
    models = APP / "public/datasets"
    suffix = "" if days == 30 else f"-{days}d"
    file = f"patient-observations{suffix}.json"
    original = json.loads((models / file).read_bytes())
    for stage in ("dev", "qa", "prod"):
        relocated = json.loads((models / stage / file).read_bytes())
        assert relocated["dataset"] != original["dataset"]
        assert relocated["snapshot"]["features"] == original["snapshot"]["features"]
        assert relocated["snapshot"]["target"] == f"hospitalized_{days}d"
        prepared = snapshot_rows(receipt=relocated)
        split = next(
            x for x in relocated["assignments"] if x["method"] == "patient_time"
        )
        source = next(
            x for x in original["assignments"] if x["method"] == "patient_time"
        )
        assert source["audit"] == split["audit"]
        held = split["audit"]["counts"]["held_out_evaluation"]
        assert (held["rows"], held["patients"], held["positives"]) == (
            rows,
            patients,
            positives,
        )
        assert all(
            row["dataset_version_id"] == prepared["snapshots"][0]["dataset_version_id"]
            for row in prepared["splits"]
        )


def test_stage_switch_is_scoped_and_rejects_stale_selection(tmp_path: Path) -> None:
    registry = tmp_path / "registry.json"
    source = (APP / "infra/stage-bindings.json").read_bytes()
    registry.write_bytes(source)
    before = json.loads(source)
    prior = before["active"]["dev"]
    destination = "standalone" if prior.endswith("-shared") else "shared"
    switched = select(
        registry=registry, stage="dev", destination=destination, expected=prior
    )
    with pytest.raises(ValueError, match="Re-read"):
        select(registry=registry, stage="dev", destination=destination, expected=prior)
    active = json.loads(registry.read_bytes())["active"]
    assert active == {**before["active"], "dev": switched["active"]}
    select(
        registry=registry,
        stage="dev",
        destination=prior.removeprefix("dev-"),
        expected=switched["active"],
    )
    assert registry.read_bytes() == source


@pytest.mark.parametrize(
    ("schema", "example"),
    [
        ("environment-handoff-v3", "prod-handoff"),
    ],
)
def test_release_contract_examples(schema: str, example: str) -> None:
    contracts = APP / "public/contracts"
    validator = Draft202012Validator(
        json.loads((contracts / f"{schema}.schema.json").read_bytes())
    )
    payload = json.loads((contracts / f"{example}.example.json").read_bytes())
    validator.validate(payload)
    assert not validator.is_valid({**payload, "schema_version": "unsupported"})


def test_hospitalization_auc_specifications_share_the_same_metric_and_population_contract() -> (
    None
):
    from objects import document, sha
    from recipe_scoring import scoring_spec_bytes
    from score_challenger import scoring_spec

    registered = json.loads((APP / "infra/hospitalization-auc-specs.json").read_bytes())
    for horizon in ("", "-60d", "-90d"):
        manifest = json.loads(
            (APP / f"public/datasets/dev/model-inputs{horizon}.json").read_bytes()
        )
        prep = {
            "operation": "select_numeric_features_in_order",
            "columns": manifest["features"],
        }
        centroid = scoring_spec(preprocessing=prep, family="nearest-centroid")
        for family in ("random-forest", "xgboost", "catboost"):
            tree = scoring_spec(preprocessing=prep, family=family)
            assert registered == {
                "centroid": sha(document(centroid)),
                "probability": sha(document(tree)),
            }
            assert scoring_spec_bytes(preprocessing=prep, family=family) == document(tree)
            assert scoring_spec_bytes(preprocessing=prep, family="nearest-centroid") == document(centroid)
            assert {**tree, "prediction": centroid["prediction"]} == centroid


@pytest.mark.parametrize("denied", [False, True])
def test_evaluator_check_refreshes_only_configured_credentials(
    denied: bool, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from unittest.mock import Mock
    from google.auth.exceptions import RefreshError
    from google.auth.transport.requests import Request
    import score_challenger as evaluator

    caller, target = Mock(), Mock()
    principal = "evaluator@example.iam.gserviceaccount.com"
    scopes = ["https://www.googleapis.com/auth/cloud-platform"]
    resolve = Mock(return_value={"evaluator": principal})
    default = Mock(return_value=(caller, "configured-project"))
    impersonate = Mock(return_value=target)
    monkeypatch.setattr(evaluator, "resolve", resolve)
    monkeypatch.setattr(evaluator.google.auth, "default", default)
    monkeypatch.setattr(evaluator.impersonated_credentials, "Credentials", impersonate)
    if denied:
        target.refresh.side_effect = RefreshError(
            "iam.serviceAccounts.getAccessToken denied test-secret"
        )
        with pytest.raises(SystemExit) as failure:
            evaluator.check_evaluator_access(revision="test-dev")
        assert str(failure.value) == "iam.serviceAccounts.getAccessToken"
    else:
        target.token = "test-secret"
        assert evaluator.check_evaluator_access(revision="test-dev") is None
    resolve.assert_called_once_with(stage="dev", revision="test-dev")
    default.assert_called_once_with(scopes=scopes)
    impersonate.assert_called_once_with(
        source_credentials=caller, target_principal=principal, target_scopes=scopes, lifetime=900
    )
    assert isinstance(target.refresh.call_args.args[0], Request)
    assert target.refresh.call_count == 1
    assert capsys.readouterr() == ("", "")
