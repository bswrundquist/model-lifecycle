"""Read only pinned, authorized files and return aggregate evidence for a frozen model."""

from __future__ import annotations

from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import pandas as pd
from archive import restore
from datasets import apply_operating_rule
from healthpipe.audit import read_json
from healthpipe.config import Config
from healthpipe.thresholds import choose_policies, sweep, threshold_grid
from metric_audit import (
    divide,
    operating_counts,
    probabilities,
    verify_test,
    verify_values,
)
from pins import require
from templates import checked_config

BASE_FILES = {
    "config.resolved.json",
    "bundle/manifest.json",
    "predictions.parquet",
    "splits.parquet",
    "uncertainty.json",
    "metrics.json",
}


def policy_table(
    cfg: Config,
    rows: pd.DataFrame,
    policy: dict,
    policies: dict,
    preview: float | None,
    proposed: dict | None = None,
) -> list[dict]:
    """No test labels or test-sweep table enter this function."""
    require(not rows.empty and rows.split.eq("threshold").all(), "Only threshold rows may inform a new rule.")
    y, p = probabilities(rows, cfg, "")
    options: list[dict] = []
    opt = cfg.thresholds
    require(
        not proposed or (cfg.task == "binary" and preview is None), "Choose one binary policy to compare."
    )
    if cfg.task == "multiclass":
        confidence = p.max(axis=1)
        correct = p.argmax(axis=1) == y
        for cut in sorted({opt.min_confidence, 0.0, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0}):
            accepted = confidence >= cut
            n = int(accepted.sum())
            options.append(
                {
                    "name": "argmax",
                    "cutoff": cut,
                    "selected": cut == opt.min_confidence,
                    "metrics": {
                        "accepted_count": n,
                        "review_count": len(y) - n,
                        "coverage": n / len(y),
                        "accuracy_on_accepted": divide(int(correct[accepted].sum()), n),
                    },
                }
            )
        if preview is not None:
            accepted = confidence >= preview
            n = int(accepted.sum())
            options.append(
                {
                    "name": "preview",
                    "cutoff": preview,
                    "selected": False,
                    "metrics": {
                        "accepted_count": n,
                        "review_count": len(y) - n,
                        "coverage": n / len(y),
                        "accuracy_on_accepted": divide(int(correct[accepted].sum()), n),
                    },
                }
            )
        return options
    scores = p[:, 1]
    grid = sweep(
        y, scores, threshold_grid(scores, cfg), fp_cost=opt.fp_cost, fn_cost=opt.fn_cost, beta=opt.beta
    )
    choices = choose_policies(grid, cfg)
    require(
        policies.keys() == choices.keys()
        and policy["name"] == opt.deployment
        and policy["selection_split"] == "threshold"
        and policy["feasible"] is True,
        "Binary policy is missing or does not match the approved rule.",
    )
    for name, choice in choices.items():
        # The native archive also includes test_metrics for each alternative.
        # Never return them to the selection workflow or use them to rank rules.
        saved = policies[name]
        require(
            all(
                saved[k] == value
                for k, value in choice.items()
                if k not in {"selection_metrics", "test_metrics"}
            ),
            "Archived policy differs from development-only selection.",
        )
        selected = name == opt.deployment
        cut = choice["threshold"]
        if selected:
            require(
                cut is not None and policy["threshold"] == cut,
                "Fitted cutoff differs from threshold selection.",
            )
        values = None
        if cut is not None:
            values = operating_counts(y, scores, cut, cfg)
            verify_values(values, saved["selection_metrics"], "threshold selection")
        else:
            require(saved["selection_metrics"] is None, "An infeasible rule cannot have a selected score.")
        options.append({"name": name, "cutoff": cut, "selected": selected, "metrics": values})
    if proposed:
        # Never substitute the new rule into the archived config, prediction
        # labels, model policy or bootstrap. Only the development trade-off is new.
        native = cfg.model_dump(mode="json")
        apply_operating_rule(native, proposed)
        draft = checked_config(native)
        options.append(proposed_policy(y, scores, draft))
    elif preview is not None:
        options.append(
            {
                "name": "preview",
                "cutoff": preview,
                "selected": False,
                "metrics": operating_counts(y, scores, preview, cfg),
            }
        )
    return options


def proposed_policy(y: np.ndarray, scores: np.ndarray, cfg: Config) -> dict:
    opt = cfg.thresholds
    grid = sweep(
        y, scores, threshold_grid(scores, cfg), fp_cost=opt.fp_cost, fn_cost=opt.fn_cost, beta=opt.beta
    )
    result = choose_policies(grid, cfg)[opt.deployment]
    cut = result["threshold"]
    values = None
    if cut is not None:
        values = operating_counts(y, scores, cut, cfg)
        verify_values(values, result["selection_metrics"], "proposed rule")
    return {"name": "preview", "cutoff": cut, "selected": False, "metrics": values}


def audit(
    folder: Path,
    cfg: Config,
    manifest: dict,
    metrics: dict,
    uncertainty: dict,
    preview: float | None = None,
    proposed: dict | None = None,
) -> dict:
    """Reconcile row order, split membership, operating policy and all final metric families."""
    rows = pd.read_parquet(folder / "predictions.parquet")
    assignment = pd.read_parquet(folder / "splits.parquet")
    expected = assignment[assignment.split.ne("excluded")]
    for exported, original in (
        ("row_position", "row_position"),
        ("patient_id", cfg.patient_id),
        ("split", "split"),
        ("row_id", cfg.row_id),
    ):
        if original:
            require(
                np.array_equal(rows[exported], expected[original]),
                "Archived prediction identities and ordered split membership differ.",
            )
    require(rows.row_position.is_unique, "Duplicate archived prediction positions.")
    policy = manifest["policy"]
    choices = []
    selection = rows[rows.split == "threshold"]
    if cfg.task != "regression":
        policies = read_json(folder / "policies.json")
        require(policies.get("schema_version") == 1, "Unsupported threshold policy schema.")
        choices = policy_table(cfg, selection, policy, policies["policies"], preview, proposed)
    test = rows[rows.split == "test"]
    checks = verify_test(cfg, test, metrics, policy, uncertainty)
    return {
        "checks": checks,
        "testRows": len(test),
        "selectionRows": len(selection),
        "selectionPatients": int(selection.patient_id.nunique()),
        "options": choices,
    }


def inspect(root: Path, request: dict) -> dict:
    from receipts import prior

    receipt = prior(root, request)
    require(
        receipt["runId"] == request["runId"] and receipt["configSha256"] == request["configSha256"],
        "This model or configuration differs from the verified receipt.",
    )
    files = BASE_FILES if receipt["task"] == "regression" else BASE_FILES | {"policies.json"}
    with TemporaryDirectory(prefix="metric-check-") as work:
        folder = Path(work)
        restore(root, folder, receipt, files)
        cfg = checked_config(read_json(folder / "config.resolved.json"))
        manifest = read_json(folder / "bundle/manifest.json")
        require(
            cfg.model_dump(mode="json") == receipt["config"]
            and cfg.task == receipt["task"]
            and manifest["run_id"] == receipt["runId"]
            and manifest["class_order"] == cfg.class_order
            and manifest["estimator_sha256"] == receipt["runtime"]["estimator"]["sha256"]
            and {
                k: v for k, v in manifest["policy"].items() if k not in {"selection_metrics", "test_metrics"}
            }
            == receipt["runtime"]["policy"],
            "Historical configuration or bundle policy mismatch.",
        )
        metrics = read_json(folder / "metrics.json")
        uncertainty = read_json(folder / "uncertainty.json")
        require(
            uncertainty == receipt["uncertainty"]
            and metrics["test"] == receipt["metrics"]
            and metrics["baseline"] == receipt["internal"]
            and metrics["dummy"] == receipt["dummy"],
            "Historical scores differ from the canonical archive.",
        )
        preview = request.get("previewCutoff")
        require(
            preview is None
            or (cfg.task != "regression" and type(preview) in (int, float) and 0 <= preview <= 1),
            "Enter a classification cutoff between 0 and 1.",
        )
        proposed = request.get("previewRule")
        require(
            proposed is None
            or (type(proposed) is dict and bool(proposed) and cfg.task == "binary" and preview is None),
            "Only one binary rule may be compared.",
        )
        return audit(folder, cfg, manifest, metrics, uncertainty, preview, proposed)
