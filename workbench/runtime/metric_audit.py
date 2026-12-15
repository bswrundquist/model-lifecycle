"""Independent checks on archived scores. No fitting or producer metric functions."""

from __future__ import annotations

import math

import numpy as np
import pandas as pd
from healthpipe.config import Config
from pins import require

Values = dict[str, float | int | None]


def same_number(actual: float | None, expected: float | None) -> bool:
    if actual is None or expected is None:
        return actual is expected
    return (
        not isinstance(expected, bool)
        and math.isfinite(actual)
        and math.isfinite(expected)
        and math.isclose(actual, expected, rel_tol=1e-11, abs_tol=1e-13)
    )


def verify_values(actual: Values, recorded: Values, name: str) -> None:
    require(set(actual) == set(recorded), f"Different {name} metric definitions in the archive.")
    for key, value in actual.items():
        require(same_number(value, recorded[key]), f"Independent {name} check failed for {key}.")


def divide(numerator: float, denominator: float) -> float | None:
    return float(numerator / denominator) if denominator else None


def ranking(y: np.ndarray, probability: np.ndarray) -> Values:
    """Rank whole blocks of tied scores. AP uses precision after each complete block."""
    n = len(y)
    positive = int(y.sum())
    if positive in (0, n):
        return {"roc_auc": None, "average_precision": None}
    order = np.argsort(-probability, kind="stable")
    ends = np.r_[np.flatnonzero(np.diff(probability[order])), n - 1]
    tp = y[order].cumsum()[ends]
    alerts = ends + 1
    increments = np.diff(np.r_[0, tp])
    # Within each tie block a positive wins half the ties with negatives.
    negatives = n - positive
    fp = alerts - tp
    tied = np.diff(np.r_[0, fp])
    wins = (negatives - fp + 0.5 * tied) * increments
    return {
        "roc_auc": float(wins.sum() / (positive * negatives)),
        "average_precision": float(np.sum(increments * (tp / alerts)) / positive),
    }


def operating_counts(y: np.ndarray, scores: np.ndarray, cut: float, cfg: Config) -> Values:
    positive, alert = y == 1, scores >= cut
    tp = int(np.count_nonzero(positive & alert))
    fp = int(np.count_nonzero(~positive & alert))
    fn = int(np.count_nonzero(positive & ~alert))
    tn = len(y) - tp - fp - fn
    n, alerts, events = len(y), tp + fp, tp + fn
    opt = cfg.thresholds
    odds = cut / (1 - cut) if cut < 1 else None
    beta = opt.beta
    # Rescale the same F-beta ratio for beta > 1 to avoid overflow.
    weight = max((1 / beta if beta > 1 else beta) ** 2, np.finfo(float).tiny)
    denom = events + weight * alerts if beta > 1 else weight * events + alerts
    return {
        "threshold": cut,
        "sample_count": n,
        "tp": tp,
        "fp": fp,
        "tn": tn,
        "fn": fn,
        "prevalence": events / n,
        "accuracy": (tp + tn) / n,
        "recall": divide(tp, events),
        "specificity": divide(tn, n - events),
        "balanced_accuracy": (tp / events + tn / (n - events)) / 2 if 0 < events < n else None,
        "precision": divide(tp, alerts),
        "npv": divide(tn, n - alerts),
        "f1": divide(2 * tp, events + alerts),
        "f2": divide(5 * tp, 4 * events + alerts),
        "beta": beta,
        "f_beta": divide((1 + weight) * tp, denom),
        "mcc": divide(n * tp - events * alerts, math.sqrt(events * (n - events) * alerts * (n - alerts))),
        "alert_count": alerts,
        "alert_rate": alerts / n,
        "expected_cost": (fp * opt.fp_cost + fn * opt.fn_cost) / n,
        "net_benefit": (tp - fp * odds) / n if odds is not None else None,
        "net_benefit_all": (events - (n - events) * odds) / n if odds is not None else None,
        "net_benefit_none": 0.0,
    }


def multiclass(y: np.ndarray, p: np.ndarray, confidence: float) -> Values:
    k = p.shape[1]
    chosen = p.argmax(axis=1)
    correct = chosen == y
    support = np.bincount(y, minlength=k)
    selected = np.bincount(chosen, minlength=k)
    true = np.bincount(y[correct], minlength=k)
    accepted = p.max(axis=1) >= confidence
    true_prob = p[np.arange(len(y)), y]
    # Class ties go to the earlier index, including at the top-two boundary.
    ahead = (p > true_prob[:, None]) | ((p == true_prob[:, None]) & (np.arange(k) < y[:, None]))
    result: Values = {
        "sample_count": len(y),
        "accuracy": float(correct.mean()),
        "min_confidence": confidence,
        "accepted_count": int(accepted.sum()),
        "review_count": int((~accepted).sum()),
        "coverage": float(accepted.mean()),
        "accuracy_on_accepted": divide(correct[accepted].sum(), accepted.sum()),
        "top_2_accuracy": float(np.mean(ahead.sum(axis=1) < 2)),
        "brier_score": float(np.mean(np.sum((p - (np.arange(k) == y[:, None])) ** 2, axis=1))),
    }
    for key, numerator, denominator in (
        ("precision", true, selected),
        ("recall", true, support),
        ("f1", 2 * true, support + selected),
    ):
        valid = denominator > 0
        per_class = numerator[valid] / denominator[valid]
        result[key + "_micro"] = divide(numerator.sum(), denominator.sum())
        result[key + "_macro"] = float(per_class.mean()) if len(per_class) else None
        weights = support[valid]
        # scikit-learn excludes undefined classes and normalizes the remaining weights.
        result[key + "_weighted"] = float(np.average(per_class, weights=weights)) if weights.sum() else None
    result["balanced_accuracy"] = result["recall_macro"] if support.all() else None
    return result


def classification(y: np.ndarray, p: np.ndarray, cfg: Config, cut: float) -> Values:
    actual = p[np.arange(len(y)), y]
    eps = np.finfo(p.dtype).eps
    result: Values = {"log_loss": float(-np.log(np.clip(actual, eps, 1 - eps)).mean())}
    if cfg.task == "binary":
        scores = p[:, 1]
        result.update(ranking(y, scores))
        result.update(operating_counts(y, scores, cut, cfg))
        result["brier_score"] = float(np.mean((y - scores) ** 2))
        residuals = scores - y
    else:
        result.update(multiclass(y, p, cut))
        scores = p.max(axis=1)
        residuals = scores - (p.argmax(axis=1) == y)
    gaps = np.bincount(np.minimum(np.floor(scores * 10).astype(int), 9), weights=residuals)
    result["expected_calibration_error"] = float(np.abs(gaps).sum() / len(y))
    return result


def regression(
    y: np.ndarray, p: np.ndarray, cfg: Config, bounds: np.ndarray | None, patients: np.ndarray | None = None
) -> Values:
    require(np.isfinite(y).all() and np.isfinite(p).all(), "Expected finite target and regression scores.")
    errors = p - y
    magnitude = np.abs(errors)
    mse = float(np.dot(errors, errors) / len(y))
    variance = float(np.var(y))
    floor = cfg.mape_min_abs_target
    result: Values = {
        "sample_count": len(y),
        "mse": mse,
        "rmse": math.sqrt(mse),
        "mae": float(magnitude.mean()),
        "bias": float(errors.mean()),
        "r2": 1 - mse / variance if np.ptp(y) and variance > 0 else None,
        "rmsle": float(np.sqrt(np.mean((np.log1p(y) - np.log1p(p)) ** 2)))
        if np.min(y) >= 0 and np.min(p) >= 0
        else None,
        "mape_percent": float(np.mean(np.abs(errors / y)) * 100)
        if floor is not None and np.min(np.abs(y)) >= floor
        else None,
    }
    for key, percentile in zip(
        ("median_absolute_error", "absolute_error_p90", "absolute_error_p95", "absolute_error_p99"),
        (50, 90, 95, 99),
        strict=True,
    ):
        result[key] = float(np.percentile(magnitude, percentile))
    if bounds is not None:
        low, high = bounds.T
        require(np.isfinite(bounds).all() and (low <= high).all(), "Invalid regression interval.")
        inside = (low <= y) & (y <= high)
        result.update(interval_coverage=float(inside.mean()), interval_mean_width=float(np.mean(high - low)))
        if patients is not None:
            result["patient_block_interval_coverage"] = 1 - len(np.unique(patients[~inside])) / len(
                np.unique(patients)
            )
    return result


def probabilities(rows: pd.DataFrame, cfg: Config, prefix: str) -> tuple[np.ndarray, np.ndarray]:
    y = pd.Categorical(rows.y_true, categories=cfg.class_order).codes.astype(int)
    p = rows[[f"{prefix}proba_{i}" for i in range(len(cfg.class_order))]].to_numpy(dtype=float)
    require(
        y.size
        and (y >= 0).all()
        and np.isfinite(p).all()
        and np.min(p) >= 0
        and np.max(p) <= 1
        and np.allclose(p.sum(axis=1), 1, rtol=0, atol=1e-7),
        "Archived scores or labels do not match the declared class order.",
    )
    return y, p


def verify_intervals(
    cfg: Config,
    rows: pd.DataFrame,
    estimates: Values,
    recorded: dict,
    y: np.ndarray,
    p: np.ndarray,
    cut: float,
    bounds: np.ndarray | None,
) -> dict:
    """Match the producer's patient-level draw stream and independently calculate its estimates."""
    groups = list(rows.groupby("patient_id", sort=False).indices.values())
    require(
        recorded["unit"] == "patient"
        and recorded["patients"] == len(groups)
        and recorded["confidence"] == cfg.ci.confidence
        and recorded["requested_replicates"] == cfg.ci.resamples,
        "Bootstrap group, confidence or replicate count differs from the frozen configuration.",
    )
    metrics = recorded["metrics"]
    for key, summary in metrics.items():
        require(
            key in estimates and same_number(estimates[key], summary["estimate"]),
            "Bootstrap point estimate does not match the verified test score.",
        )
    # Avoid an unbounded bootstrap inside an interactive request. Always validate
    # point estimates and explicitly report whether the bounds were replayed.
    replay = cfg.ci.resamples * len(rows) <= 2_000_000 and cfg.ci.resamples <= 1000
    if replay:
        rng = np.random.default_rng(cfg.seed)
        series: dict[str, list[float]] = {key: [] for key in metrics}
        for _ in range(cfg.ci.resamples if len(groups) > 1 else 0):
            draw = rng.integers(len(groups), size=len(groups))
            indices = np.concatenate([groups[n] for n in draw])
            if cfg.task == "regression":
                results = regression(
                    y[indices], p[indices], cfg, bounds[indices] if bounds is not None else None
                )
            else:
                results = classification(y[indices], p[indices], cfg, cut)
            for key, values in series.items():
                value = results[key]
                if value is not None:
                    values.append(value)
        alpha = (1 - cfg.ci.confidence) / 2
        for key, values in series.items():
            expected = metrics[key]
            lower, upper = np.quantile(values, [alpha, 1 - alpha]) if len(values) >= 2 else (None, None)
            require(
                len(values) == expected["valid_replicates"]
                and same_number(lower, expected["lower"])
                and same_number(upper, expected["upper"]),
                f"Patient bootstrap interval mismatch for {key}.",
            )
    return {"intervals": len(metrics), "boundsReplayed": replay, "resamples": cfg.ci.resamples}


def verify_test(cfg: Config, rows: pd.DataFrame, recorded: dict, policy: dict, uncertainty: dict) -> dict:
    """Check the holdout only at the exact frozen model rule and the two native baselines."""
    require(len(rows) > 0 and rows.split.eq("test").all(), "Expected a nonempty frozen test split.")
    checks = {}
    for name, prefix in (("test", ""), ("baseline", "baseline_"), ("dummy", "dummy_")):
        prediction = rows[prefix + "prediction"].to_numpy()
        bounds = None
        cut = 0.0
        if cfg.task == "regression":
            y = rows.y_true.to_numpy(dtype=float)
            p = prediction.astype(float)
            if name == "test" and cfg.interval_alpha is not None:
                bounds = rows[["interval_lower", "interval_upper"]].to_numpy(dtype=float)
            values = regression(y, p, cfg, bounds, rows.patient_id.to_numpy())
        else:
            y, p = probabilities(rows, cfg, prefix)
            if cfg.task == "binary":
                cut = 0.5 if prefix else policy["threshold"]
                predicted = (p[:, 1] >= cut).astype(int)
            else:
                cut = cfg.thresholds.min_confidence
                predicted = p.argmax(axis=1)
                require(
                    policy.get("min_confidence") == cut
                    and policy.get("name") == "argmax"
                    and np.array_equal(rows[prefix + "review"], p.max(axis=1) < cut),
                    "Multiclass review flags differ from the frozen confidence rule.",
                )
            require(
                np.array_equal(prediction, np.asarray(cfg.class_order)[predicted]),
                f"{name} labels disagree with scores and the frozen rule.",
            )
            values = classification(y, p, cfg, cut)
            size = len(cfg.class_order)
            matrix = np.bincount(size * y + predicted, minlength=size**2).reshape(size, size)
            detail = recorded[prefix + "details"]
            require(
                detail["class_order"] == cfg.class_order and detail["confusion_matrix"] == matrix.tolist(),
                f"{name} confusion matrix or class order differs from predictions.",
            )
            for counts, normalized in zip(matrix, detail["confusion_matrix_normalized"], strict=True):
                for count, fraction in zip(counts, normalized, strict=True):
                    require(
                        same_number(divide(count, counts.sum()), fraction),
                        f"{name} normalized confusion matrix differs from predictions.",
                    )
        verify_values(values, recorded[name], name)
        if name == "test":
            checks.update(verify_intervals(cfg, rows, values, uncertainty, y, p, cut, bounds))
        checks[name] = len(values)
    return checks
