"""Standalone adapter acceptance on a fresh synthetic workspace.

No changes to application history, upstream files, cloud resources or patient data.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
from pathlib import Path
from tempfile import mkdtemp
from uuid import uuid4

from jsonschema import Draft202012Validator

CHECKOUT = Path(os.getenv("HEALTHPIPE_ROOT", Path(__file__).resolve().parents[3] / "vertex-ai-pipelines"))
WORKER = Path(__file__).with_name("worker.py").resolve()
ENTRIES = {
    "simple_classification": ("binary", "roc_auc"),
    "advanced_classification": ("binary", "roc_auc"),
    "simple_multiclass_classification": ("multiclass", "f1_macro"),
    "advanced_multiclass_classification": ("multiclass", "f1_macro"),
    "simple_regression": ("regression", "rmse"),
    "advanced_regression": ("regression", "rmse"),
    "temporal_classification": ("temporal", "roc_auc"),
}


def check(condition: bool, message: str):
    if not condition:
        raise RuntimeError(message)


def call(root: Path, command: str, request: dict, *, expect_error: str | None = None):
    child = subprocess.run(
        [str(CHECKOUT / ".venv/bin/python"), str(WORKER), command, "-"],
        input=json.dumps({**request, "root": str(root)}),
        text=True,
        check=False,
        capture_output=True,
        timeout=240,
        env={key: value for key, value in os.environ.items() if key in {"HOME", "PATH", "TMPDIR", "LANG"}}
        | {
            "HEALTHPIPE_ROOT": str(CHECKOUT),
            "PYTHONDONTWRITEBYTECODE": "1",
            "WORKBENCH_SYNTHETIC_DEBUG": "1",
        },
    )
    result = json.loads(child.stdout)
    if expect_error is not None:
        check(
            child.returncode != 0 and not result["ok"] and expect_error in result["error"],
            f"{command} should reject {expect_error}: {str(result)[:400]}",
        )
    else:
        check(
            child.returncode == 0 and result["ok"],
            f"{command}: {result.get('error')}\n{child.stderr[-2500:]}",
        )
    return result


def exercise(
    root: Path, entry: str, approved: dict, commit: str, *, feature_set="all", budget=3, resources=None
):
    kind, metric = ENTRIES[entry]
    run = "run-" + uuid4().hex
    request = {
        **{k: v for k, v in approved[kind].items() if k != "features"},
        "model": kind,
        "entryPoint": entry,
        "commit": commit,
        "runId": run,
        "operationId": "op-" + uuid4().hex,
        "attempt": 1,
        "job": "local/" + run,
        "artifactUri": str(root / "archives"),
        "resources": resources or {"cpu": 2, "memory": 8},
        "featureSet": feature_set,
        "budget": budget,
    }
    review = call(root, "preflight", request)
    expected = {"weak": ["age"], "partial": ["marker"], "all": approved[kind]["features"]}[feature_set]
    check(review["dataset"]["features"] == expected, "Requested feature selection differs from review.")
    request.update(
        configSha256=review["configSha256"],
        configUri=review["configUri"],
        templateSha256=review["template"]["sha256"],
    )
    receipt = call(root, "train", request)
    schemas = Path(__file__).with_name("schemas")
    for name, value in (
        ("publication-v1", json.loads(Path(request["inputManifest"]).read_bytes())),
        ("healthpipe-config-v1", review["config"]),
        ("healthpipe-receipt-v1", receipt),
    ):
        schema = json.loads((schemas / f"{name}.schema.json").read_bytes())
        Draft202012Validator(schema).validate(value)
    check(
        receipt["basis"]["id"] == review["basis"]["id"]
        and receipt["config"] == review["config"]
        and receipt["config"]["search"]["budget"] == budget
        and receipt["parity"]
        and receipt["template"]["cache"] is False
        and receipt["metrics"][metric] is not None,
        "Unverified execution contract.",
    )
    check(
        len(receipt["split"]["roles"]) == 5 and receipt["card"]["contentType"] == "text/html",
        "Missing artifact or role evidence.",
    )
    record = {
        "entryPoint": entry,
        "task": receipt["task"],
        "runId": run,
        "environment": receipt["environment"],
        "featureSet": feature_set,
        "trialBudget": budget,
        "templateSha256": review["template"]["sha256"],
        "family": receipt["selectedModel"]["family"],
        "metric": metric,
        "score": receipt["metrics"][metric],
        "testRows": receipt["basis"]["rows"],
        "testPatients": receipt["basis"]["patients"],
        "cardBytes": receipt["card"]["size"],
        "cardSha256": receipt["card"]["sha256"],
        "verifiedArtifacts": len(receipt["artifacts"]),
        "runtimeParity": receipt["parity"],
    }
    print(json.dumps(record), flush=True)
    (root / f"{run}.json").write_text(json.dumps({"request": request, "receipt": receipt}, indent=2))
    return request, receipt, record


def variation(root: Path, commit: str) -> dict:
    """A different resource profile, horizon-free regression and a new same-environment cohort."""
    publications = [
        call(root, "prepare", {"environment": "dev", "publication": name, "horizonlessRegression": True})[
            "datasets"
        ]
        for name in ("original", "followup")
    ]
    entry = "advanced_regression"
    limits = {"cpu": 3, "memory": 12}
    request, receipt, record = exercise(root, entry, publications[0], commit, budget=4, resources=limits)
    check(
        receipt["config"]["horizon_days"] is None and receipt["basis"]["horizonDays"] is None,
        "A horizon was silently substituted.",
    )
    check(
        receipt["template"]["resources"] == limits
        and receipt["config"]["resources"] == {"cpu": 3, "memory_gb": 12},
        "Compiled limits differ from archive.",
    )
    check(
        len([trial for trial in receipt["trials"] if trial["role"] == "Optuna"]) == 4,
        "Requested budget did not reach the optimizer.",
    )
    followup = publications[1]["regression"]
    run = "evaluation-" + uuid4().hex
    evaluation = {
        **request,
        **{k: v for k, v in followup.items() if k != "features"},
        "runId": run,
        "operationId": "op-" + uuid4().hex,
        "job": "local/" + run,
    }
    for key in ("configUri", "configSha256"):
        del evaluation[key]
    review = call(root, "preflight", evaluation)
    measured = call(
        root,
        "evaluate",
        {
            **evaluation,
            "configSha256": review["configSha256"],
            "receipt": receipt,
            "evaluationRoot": str(root / "evaluations"),
        },
    )
    check(
        measured["basis"]["id"] == review["basis"]["id"] != receipt["basis"]["id"]
        and measured["evaluatedModelId"] == receipt["selectedModel"]["id"]
        and measured["evaluatedRunId"] == receipt["runId"]
        and measured["parity"]
        and not Path(review["archiveUri"]).exists(),
        "Expected one historical model, two independent cohorts, one fit.",
    )
    return {
        "commit": commit,
        "transport": "local native notebook",
        "training": record,
        "compiledLimits": limits,
        "archivedLimits": receipt["config"]["resources"],
        "horizonDays": receipt["config"]["horizon_days"],
        "modelId": measured["evaluatedModelId"],
        "historicalBasisId": receipt["basis"]["id"],
        "evaluationBasisId": measured["basis"]["id"],
        "evaluationRows": measured["basis"]["rows"],
        "evaluationRmse": measured["metrics"]["rmse"],
        "evaluationSha256": measured["artifact"]["sha256"],
        "independentCohort": True,
        "fitCount": 1,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, help="New empty test workspace only")
    parser.add_argument("--report", type=Path, help="Aggregate JSON evidence file")
    parser.add_argument(
        "--all", action="store_true", help="Also train every advanced preset and the ranking cases"
    )
    parser.add_argument(
        "--variation", action="store_true", help="Run only the resource and frozen evaluation variant"
    )
    args = parser.parse_args()
    root = (args.root or Path(mkdtemp(prefix="healthpipe-acceptance-"))).resolve()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    check(not any(root.iterdir()), "Select a new test directory to preserve existing history.")
    print(f"Fresh synthetic test workspace {root}", flush=True)
    commit = subprocess.check_output(["git", "-C", str(CHECKOUT), "rev-parse", "HEAD"], text=True).strip()
    if args.variation:
        evidence = json.dumps(variation(root, commit), indent=2, ensure_ascii=False) + "\n"
        (root / "variation.json").write_text(evidence)
        if args.report:
            args.report.parent.mkdir(parents=True, exist_ok=True)
            args.report.write_text(evidence)
        print(evidence)
        return
    datasets = {env: call(root, "prepare", {"environment": env})["datasets"] for env in ("dev", "qa", "prod")}
    check(
        len({obj["binary"]["fingerprint"] for obj in datasets.values()}) == 3,
        "Environments must have different synthetic inputs.",
    )
    results = {"commit": commit, "compiled": {}, "runs": [], "transport": "local native notebook"}
    for entry in ENTRIES:
        template = call(
            root, "compile", {"commit": commit, "entryPoint": entry, "resources": {"cpu": 2, "memory": 8}}
        )["template"]
        results["compiled"][entry] = template["sha256"]
        print(f"Compiled and validated {entry}", flush=True)
    for entry in ENTRIES:
        if entry.startswith("advanced_") and not args.all:
            continue
        request, receipt, record = exercise(root, entry, datasets["dev"], commit)
        results["runs"].append(record)
        if entry != "simple_classification":
            continue
        check(call(root, "ingest", request) == receipt, "Reconciliation changed immutable evidence.")
        replay = call(
            root, "evaluate", {**request, "receipt": receipt, "evaluationRoot": str(root / "replay")}
        )
        check(replay["metrics"] == receipt["metrics"] and replay["parity"], "Scoring replay differs.")
        repair = call(root, "repair", {**request, "receipt": receipt, "repairId": "renderer-v2"})
        check(
            repair["artifact"]["size"] > 0 and repair["artifact"]["uri"] != receipt["card"]["uri"],
            "Renderer-only recovery failed.",
        )
        call(root, "preflight", {**request, "environment": "qa"}, expect_error="destination environment")
        call(root, "train", {**request, "budget": 4}, expect_error="changed after review")
        call(root, "train", request, expect_error="training ID is reserved")
        call(
            root,
            "preflight",
            {**request, "entryPoint": "advanced_classification", "budget": 2, "templateSha256": None},
            expect_error="one trial per family",
        )
        bad = json.loads(json.dumps(receipt))
        next(a for a in bad["artifacts"] if a["path"] == "bundle/manifest.json")["sha256"] = "0" * 64
        call(root, "evaluate", {**request, "receipt": bad}, expect_error="SHA-256 mismatch")
        results.update(
            replay=True,
            repair=True,
            duplicateBlocked=True,
            malformedPinsBlocked=True,
            destinationMismatchBlocked=True,
            budgetChecks=True,
        )
        if args.all:
            for features in ("weak", "partial", "all"):
                _, alternative, trial = exercise(root, entry, datasets["dev"], commit, feature_set=features)
                check(
                    alternative["basis"]["id"] == receipt["basis"]["id"], "Feature set changed test identity."
                )
                results["runs"].append(trial)
            high, low, middle, tie = (r["score"] for r in results["runs"][-4:])
            check(
                high > middle > low and tie == high,
                "Predesigned feature ranking or deterministic tie failed.",
            )
            results["ranking"] = "full > marker > age, rerun tied"
    encoded = json.dumps(results, indent=2, ensure_ascii=False) + "\n"
    (root / "acceptance.json").write_text(encoded)
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(encoded)
    print(f"Verified {len(results['compiled'])} compiled graphs, {len(results['runs'])} trained studies.")


if __name__ == "__main__":
    main()
