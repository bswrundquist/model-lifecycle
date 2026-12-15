"""Pinned-runtime parity checks and evaluation of frozen target-environment models."""

from __future__ import annotations

import json
import math
import sys
from importlib.metadata import version
from pathlib import Path

import numpy as np
import pandas as pd
from datasets import Cohort
from healthpipe import predictor as runtime
from healthpipe.metrics import summarize
from healthpipe.predictor import Predictor
from pins import ContractError, encode, require, sha


def native(value):
    if isinstance(value, np.generic):
        return native(value.item())
    return None if isinstance(value, float) and not math.isfinite(value) else value


def load_verified(folder: Path, cfg: dict, entries: dict, run: str) -> Predictor:
    bundle = folder / "bundle"
    manifest = json.loads((bundle / "manifest.json").read_bytes())
    require(
        manifest["schema_version"] == 1
        and manifest["run_id"] == run
        and manifest["project"] == cfg["project"]
        and manifest["name"] == cfg["name"]
        and manifest["task"] == cfg["task"]
        and encode(manifest["class_order"]) == encode(cfg["class_order"])
        and encode(manifest["positive_class"]) == encode(cfg["positive_class"])
        and manifest["variant"] == cfg["variant"]
        and manifest["features"]["numeric"] == cfg["numeric_features"]
        and manifest["features"]["categorical"] == cfg["categorical_features"],
        "The inference manifest does not match the producer, task, class or feature contract.",
    )
    require(
        manifest["estimator_sha256"] == entries["bundle/estimator.joblib"]["sha256"],
        "Manifest and inventoried estimator disagree.",
    )
    require(
        entries["bundle/predictor.py"]["sha256"] == sha(Path(runtime.__file__).read_bytes()),
        "Pinned scoring code differs from the installed worker. Select the producer's runtime.",
    )
    require(
        tuple(map(int, manifest["python"].split(".")[:2])) == sys.version_info[:2],
        "The fitted bundle requires a different Python runtime.",
    )
    packages = {
        "numpy",
        "pandas",
        "scipy",
        "scikit-learn",
        "joblib",
        "threadpoolctl",
        "pyarrow",
        "google-cloud-storage",
    }
    require(
        set(manifest["dependencies"]) == packages
        and all(manifest["dependencies"][p] == version(p) for p in packages),
        "Scorer dependencies differ from the fitted bundle. Select its locked runtime.",
    )
    # Only this environment-scoped worker ever loads trusted producer bytes; no GCS loader fallback.
    predictor = Predictor.load(bundle)
    sample = pd.read_parquet(bundle / "smoke-input.parquet")
    expected = pd.read_parquet(bundle / "smoke-expected.parquet")
    require(
        len(sample) > 0 and list(sample) == cfg["numeric_features"] + cfg["categorical_features"],
        "Synthetic inference fixture is missing or misaligned.",
    )
    try:
        pd.testing.assert_frame_equal(
            predictor.predict_dataframe(sample), expected, check_exact=False, rtol=1e-12, atol=1e-14
        )
    except AssertionError:
        raise ContractError("Synthetic fixture parity failed for this scoring runtime.") from None
    return predictor


def score(predictor: Predictor, data: Cohort) -> tuple[dict, pd.DataFrame]:
    cfg = data.cfg.model_copy(deep=True)
    test = data.frame.loc[data.assignment.split == "test"]
    estimates = predictor.predict_dataframe(test)
    intervals = None
    threshold = predictor.policy.get("threshold")
    if cfg.task == "regression":
        scores = estimates.prediction
        if "interval_lower" in estimates:
            intervals = (estimates.interval_lower, estimates.interval_upper)
    else:
        scores = estimates[[f"proba_{i}" for i in range(len(cfg.class_order))]].to_numpy()
        if cfg.task == "multiclass":
            cfg.thresholds.min_confidence = predictor.policy["min_confidence"]
    result, _ = summarize(cfg, test[cfg.target], scores, threshold, intervals)
    if intervals:
        inside = test[cfg.target].between(*intervals)
        result["patient_block_interval_coverage"] = inside.groupby(test[cfg.patient_id]).all().mean()
    return {k: native(v) for k, v in result.items()}, estimates


def check_evaluation(folder: Path, predictor: Predictor, data: Cohort, recorded: dict) -> pd.DataFrame:
    result, estimates = score(predictor, data)
    saved = pd.read_parquet(folder / "predictions.parquet")
    test = saved[saved.split == "test"].set_index("row_position", drop=False)
    cfg = data.cfg
    try:
        require(
            test.index.tolist() == estimates.index.tolist(), "Prediction rows differ from approved holdout."
        )
        for export, key in (("y_true", cfg.target), ("patient_id", cfg.patient_id), ("row_id", cfg.row_id)):
            if key:
                pd.testing.assert_series_equal(
                    test[export], data.frame.loc[estimates.index, key], check_names=False, check_exact=True
                )
        pd.testing.assert_frame_equal(
            test[list(estimates)], estimates, check_names=False, check_exact=False, rtol=1e-12, atol=1e-14
        )
    except AssertionError:
        raise ContractError("Saved test predictions or identity differ from frozen-runtime replay.") from None
    require(set(result) == set(recorded), "Recorded test metric definitions differ from scorer output.")
    for key, value in result.items():
        expected = recorded[key]
        require(
            (value is None and expected is None)
            or (
                value is not None
                and expected is not None
                and math.isclose(value, expected, rel_tol=1e-11, abs_tol=1e-13)
            ),
            "Replayed metrics differ from the recorded test evidence.",
        )
    return estimates


def validate_evaluation_basis(receipt: dict, data: Cohort, folder: Path):
    for key in (
        "task",
        "target",
        "definition",
        "horizonDays",
        "classOrder",
        "positiveClass",
        "weights",
        "observationKey",
        "operatingRule",
    ):
        # Python compares True == 1. These are different producer class labels.
        require(
            key in receipt["basis"] and encode(receipt["basis"][key]) == encode(data.basis[key]),
            f"Incompatible {key} in prior model.",
        )
    old = receipt["config"]
    cfg = data.cfg
    require(
        old["patient_id"] == cfg.patient_id and old["row_id"] == cfg.row_id,
        "Observation key strategy differs from the original training contract.",
    )
    for group in ("numeric_features", "categorical_features"):
        require(
            set(old[group]) <= set(getattr(data.publication.config, group)),
            "This cohort does not authorize all predictors required by the frozen model.",
        )
    history = pd.read_parquet(folder / "splits.parquet")
    development = history[history.split.isin(["train", "tune", "calibration", "threshold"])]
    current = data.frame.loc[data.assignment.split == "test"]
    if cfg.split.strategy != "temporal":
        require(
            not current[cfg.patient_id].isin(development[cfg.patient_id]).any(),
            "Current test patients overlap prior development. Publish an independent cohort.",
        )
    else:
        require(
            cfg.row_id and not current[cfg.row_id].isin(development[cfg.row_id]).any(),
            "Temporal comparison requires disjoint, stable observation keys.",
        )
        require(
            old["split"]["strategy"] in ("temporal", "group_temporal")
            and pd.Timestamp(old["split"]["cutoffs"][-1]) + pd.Timedelta(days=cfg.split.embargo_days)
            <= current[cfg.index_time].min(),
            "Prior development lacks a compatible maturity cutoff and embargo.",
        )
