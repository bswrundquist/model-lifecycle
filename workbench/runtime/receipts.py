"""Normalize verified machine-readable evidence. Never parse notebook HTML for metrics."""

from __future__ import annotations

import json
import re
from pathlib import Path
from tempfile import TemporaryDirectory

import pandas as pd
from archive import BUNDLE, artifact, materialize, restore
from datasets import Cohort
from healthpipe.audit import read_json
from operating_evidence import audit
from pins import (
    ContractError,
    cloud,
    digest,
    generation,
    publish,
    require,
    safe_path,
    sha,
    slug,
)
from scoring import check_evaluation, load_verified, score, validate_evaluation_basis


def verify_identity(folder: Path, checkout: Path, request: dict, data: Cohort, review: dict) -> list:
    cfg = data.cfg
    config_ref = read_json(folder / "config.source.json")
    require(
        config_ref["uri"] == review["configUri"]
        and config_ref["sha256"] == review["configSha256"]
        and (not cloud(review["configUri"]) or config_ref["generation"] == generation(review["configUri"]))
        and sha((folder / "config.original.yaml").read_bytes()) == review["configSha256"]
        and read_json(folder / "config.resolved.json") == review["config"],
        "Archived configuration differs from the accepted parameters or pinned generation.",
    )
    environment = read_json(folder / "environment.json")
    require(
        environment["git_commit"] == request["commit"],
        "Training source commit differs from the approved pin.",
    )
    if cloud(review["archiveUri"]):
        require(environment["image"] == review["template"]["trainImage"], "Unexpected trainer image digest.")
    notebook = checkout / "pipelines" / request["entryPoint"] / "components/train/model_card.ipynb"
    require(
        notebook.read_bytes() == (folder / "source.ipynb").read_bytes()
        and read_json(folder / "notebook.status.json")["state"] == "succeeded",
        "The executed notebook source or completion status is invalid.",
    )
    require(
        read_json(folder / "source.json") == data.source, "Training used different input bytes or ordering."
    )
    try:
        pd.testing.assert_frame_equal(
            pd.read_parquet(folder / "splits.parquet"),
            data.assignment.reset_index(drop=True),
            check_exact=True,
        )
    except AssertionError:
        raise ContractError("Training role assignments differ from the approved destination.") from None
    events = [json.loads(line) for line in (folder / "events.jsonl").read_text().splitlines()]
    steps = ["load_validate", "split", "baseline", "optuna_search", "calibration"]
    if cfg.task != "regression":
        steps += ["choose_policy"]
    steps += ["evaluate_test", "save_predictions", "verify_bundle", "notebook_execution", "nbconvert"]
    executed = [
        {"step": e["stage"], "at": e["at"]}
        for e in events
        if e["state"] == "completed" and e["stage"] in steps
    ]
    require(
        [s["step"] for s in executed] == steps,
        "Missing executed training, selection or final evaluation steps.",
    )
    return executed


def study(folder: Path, cfg, manifest: dict, run: str) -> tuple[dict, list]:
    from healthpipe.models import search_space

    records = read_json(folder / "trials.json")["trials"]
    selected = read_json(folder / "selected.json")
    optimized = read_json(folder / "optuna_study.json")
    family = selected["family"]
    require(
        len(optimized["trials"]) == optimized["budget"] == cfg.search.budget
        and sum(t["role"] == "Optuna" for t in records) == cfg.search.budget,
        "Search trial evidence does not match the declared search.budget.",
    )
    chosen = [t for t in records if t["trial_id"] == manifest["selected_trial"]]
    valid = [t for t in records if t["status"] == "success" and t["role"] in {"Optuna", "untuned baseline"}]
    select = max if cfg.search.direction == "maximize" else min
    require(
        len(chosen) == 1
        and chosen[0] == {key: value for key, value in selected.items() if key != "schema_version"}
        and selected["status"] == "success"
        and selected["fit_split"] == "train"
        and selected["selection_split"] == "tune"
        and family == manifest["family"]
        and (family in search_space(cfg) or (selected["role"] == "untuned baseline" and family == "linear"))
        and selected["metric"] == cfg.search.metric
        and selected["direction"] == cfg.search.direction
        and valid
        and chosen[0]["trial_id"] == select(valid, key=lambda t: t["score"])["trial_id"],
        "Selected trial does not match the fitted model or approved families.",
    )
    summary = {
        "family": family,
        "parameters": selected["effective_parameters"],
        "trial": selected["trial_id"],
        "id": digest([run, manifest["estimator_sha256"], manifest["project"], manifest["name"]]),
        "role": selected["role"],
        "metric": selected["metric"],
        "score": selected["score"],
    }
    trials = [{k: v for k, v in t.items() if k not in {"error", "effective_parameters"}} for t in records]
    return summary, trials


def card_status(path: Path, content_type: str) -> str:
    if path.stat().st_size > 25 * 1024 * 1024:
        return "oversized"
    if content_type != "text/html":
        return "malformed"
    with path.open("rb") as stream:
        header = stream.read(4096)
        stream.seek(max(0, path.stat().st_size - 4096))
        tail = stream.read()
    if not re.search(rb"<html[\s>]", header, re.IGNORECASE) or b"</html>" not in tail.lower():
        return "malformed"
    return "verified"


def ingest(root: Path, checkout: Path, request: dict, data: Cohort, review: dict) -> dict:
    run = request["runId"]
    with TemporaryDirectory(prefix="verified-archive-") as work:
        folder = Path(work)
        state, entries = materialize(root, folder, review["archiveUri"], run)
        readiness = card_status(folder / "model_card.html", entries["model_card.html"]["contentType"])
        execution = verify_identity(folder, checkout, request, data, review)
        manifest = read_json(folder / "bundle/manifest.json")
        selected, trials = study(folder, data.cfg, manifest, run)
        metrics = read_json(folder / "metrics.json")
        predictor = load_verified(folder, review["config"], entries, run)
        check_evaluation(folder, predictor, data, metrics["test"])
        uncertainty = read_json(folder / "uncertainty.json")
        verified = audit(folder, data.cfg, manifest, metrics, uncertainty)
        feature_schema = read_json(folder / "feature_schema.json")
        output_schema = pd.read_parquet(folder / "bundle/smoke-expected.parquet").dtypes
    runtime = {
        "metricChecks": verified["checks"],
        "loader": "healthpipe.predictor.Predictor.load",
        "python": manifest["python"],
        "dependencies": manifest["dependencies"],
        "commit": request["commit"],
        "lockSha256": sha((checkout / "uv.lock").read_bytes()),
        "inputSchema": feature_schema["columns"],
        "features": manifest["features"],
        "classOrder": manifest["class_order"],
        "policy": {
            k: v for k, v in manifest["policy"].items() if k not in {"selection_metrics", "test_metrics"}
        },
        "calibration": {k: v for k, v in manifest.get("calibration", {}).items() if k != "class_support"},
        "intervalRadius": manifest.get("interval_radius"),
        "manifest": entries["bundle/manifest.json"],
        "estimator": entries["bundle/estimator.joblib"],
        "fixture": entries["bundle/smoke-input.parquet"],
        "expectedOutput": entries["bundle/smoke-expected.parquet"],
    }
    runtime["outputSchema"] = [{"name": name, "dtype": str(dtype)} for name, dtype in output_schema.items()]
    runtime["probabilityColumns"] = manifest["probability_columns"]
    trial_summary = {
        "requested": data.cfg.search.budget,
        "total": len(trials),
        "completed": sum(trial["status"] == "success" for trial in trials),
        "failed": sum(trial["status"] == "failed" for trial in trials),
        "truncated": len(trials) > 100,
        "artifact": entries["trials.json"],
    }
    if trial_summary["truncated"]:
        winner = next(t for t in trials if t["trial_id"] == selected["trial"])
        trials = trials[:100] if winner in trials[:100] else [*trials[:99], winner]
    absent = metrics["details"].get("undefined_reasons", {})
    reasons = {
        k: absent.get(k, "Undefined at the frozen rule or observed support.")
        for k, v in metrics["test"].items()
        if v is None
    }
    return {
        **review,
        "schemaVersion": 1,
        "adapter": "healthpipe-v1",
        "producer": "healthpipe",
        "job": request.get("job", f"local/{run}"),
        "runId": run,
        "operationId": request["operationId"],
        "attempt": request["attempt"],
        "model": request["model"],
        "environment": request["environment"],
        "task": data.cfg.task,
        "target": data.cfg.target,
        "execution": execution,
        "requested": {
            k: request[k] for k in ("budget", "resources", "featureSet", "features", "operatingRule") if k in request
        },
        "parameters": {"run_id": run, "config_uri": review["configUri"]},
        "metrics": metrics["test"],
        "undefinedReasons": reasons,
        "internal": metrics["baseline"],
        "internalName": "Pipeline untuned linear baseline",
        "dummy": metrics["dummy"],
        "internalPolicy": {
            "binary": "inclusive 0.5",
            "multiclass": "declared-order argmax",
            "regression": "point prediction",
        }[data.cfg.task],
        "trialSummary": trial_summary,
        "uncertainty": uncertainty,
        "selectedModel": selected,
        "trials": trials,
        "runtime": runtime,
        "artifacts": list(entries.values()),
        "card": entries["model_card.html"],
        "parity": True,
        "startedAt": state["started_at"],
        "finishedAt": state["finished_at"],
        "completion": {
            "trainer": "succeeded",
            "archive": "verified",
            "notebook": "succeeded",
            "evaluation": "verified",
            "canonicalCard": readiness,
            "trainerTask": {
                field: request["trainer"][field]
                for field in ("startedAt", "finishedAt", "state")
                if field in request.get("trainer", {})
            }
            or None,
            "renderer": request.get("renderer", "not observed" if cloud(review["archiveUri"]) else "local"),
        },
    }


def prior(root: Path, request: dict) -> dict:
    receipt = request["receipt"]
    require(
        receipt["adapter"] == "healthpipe-v1"
        and receipt["model"] == request["model"]
        and receipt["environment"] == request["environment"],
        "Cross-model or cross-environment access denied.",
    )
    archive = "/".join(
        [
            receipt["config"]["artifact_uri"].rstrip("/"),
            request["model"],
            request["environment"],
            "runs",
            receipt["runId"],
        ]
    )
    require(
        archive == receipt["archiveUri"] and receipt["completion"]["archive"] == "verified",
        "Historical artifact location or archive status is invalid.",
    )
    safe_path(root, archive, destination=True)
    pins = {a["path"]: a for a in receipt["artifacts"]}
    for name, path in (
        ("manifest", "bundle/manifest.json"),
        ("estimator", "bundle/estimator.joblib"),
        ("fixture", "bundle/smoke-input.parquet"),
        ("expectedOutput", "bundle/smoke-expected.parquet"),
    ):
        require(pins.get(path) == receipt["runtime"][name], "Historical runtime pin or SHA-256 mismatch.")
    require(
        receipt["selectedModel"]["id"]
        == digest(
            [
                receipt["runId"],
                pins["bundle/estimator.joblib"]["sha256"],
                request["model"],
                request["environment"],
            ]
        ),
        "Runtime payload differs from the recorded model identity.",
    )
    return receipt


def evaluate(root: Path, request: dict, data: Cohort) -> dict:
    receipt = prior(root, request)
    with TemporaryDirectory(prefix="frozen-runtime-") as work:
        folder = Path(work)
        pins = restore(root, folder, receipt, BUNDLE | {"splits.parquet"})
        validate_evaluation_basis(receipt, data, folder)
        predictor = load_verified(folder, receipt["config"], pins, receipt["runId"])
        metrics, predictions = score(predictor, data)
        evaluation = {
            "runId": request["runId"],
            "metrics": metrics,
            "basis": data.basis,
            "parity": True,
            "evaluatedRunId": receipt["runId"],
            "runtime": receipt["runtime"]["manifest"],
            "evaluatedModelId": receipt["selectedModel"]["id"],
            "configSha256": request["configSha256"],
        }
        output = request.get("evaluationRoot")
        if output:
            require(cloud(output) == cloud(receipt["archiveUri"]), "Evaluation storage mode differs.")
            uri = "/".join(
                [
                    output.rstrip("/"),
                    request["model"],
                    request["environment"],
                    request["runId"],
                    receipt["runId"],
                    "predictions.parquet",
                ]
            )
            payload = predictions.rename_axis("row_position").reset_index().to_parquet(index=False)
            published = publish(root, uri, payload, "application/vnd.apache.parquet")
            evaluation["artifact"] = artifact(
                "predictions.parquet", uri, payload, generation(published) or sha(payload)
            )
        return evaluation


def repair(root: Path, request: dict) -> dict:
    from healthpipe.notebook_html import convert_notebook

    receipt = prior(root, request)
    repair_id = slug("repairId", request["repairId"])
    require(
        receipt["runId"] == request["runId"]
        and receipt["config"]["artifact_uri"] == request["artifactUri"].rstrip("/"),
        "Repair must use the original run and approved output base.",
    )
    with TemporaryDirectory(prefix="renderer-only-") as work:
        folder = Path(work)
        entries = restore(root, folder, receipt, {"executed.ipynb"})
        rendered = folder / "model_card.html"
        convert_notebook(folder / "executed.ipynb", rendered, view="card")
        require(card_status(rendered, "text/html") == "verified", "Repaired card is malformed or oversized.")
        payload = rendered.read_bytes()
    uri = f"{receipt['archiveUri']}/repairs/{repair_id}/model_card.html"
    published = publish(root, uri, payload, "text/html")
    revised = artifact("model_card.html", uri, payload, generation(published) or sha(payload))
    revised["path"] = f"repairs/{repair_id}/model_card.html"
    return {
        "artifact": revised,
        "source": entries["executed.ipynb"],
        "repairId": repair_id,
        "mode": "renderer-only",
    }
