"""Read a generation-pinned, data-only model and apply its registered risk adapter."""

from __future__ import annotations

import json
import math
import re
import struct
from bisect import bisect_left, bisect_right
from collections.abc import Sequence
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    import polars as pl
    from objects import ObjectPin

CENTROID_RULE = "squared_distance_to_class_0_minus_squared_distance_to_class_1"
PREFIX = {
    "nearest-centroid": "centroid",
    "random-forest": "forest",
    "xgboost": "xgb",
    "catboost": "cat",
}


def scoring_spec(*, preprocessing: dict, family: str) -> dict:
    return {
        "version": "scoring-v1",
        "metric": "roc_auc",
        "algorithm": "pairwise-positive-wins-half-credit-for-ties",
        "prediction": CENTROID_RULE
        if family == "nearest-centroid"
        else "registered_positive_class_probability",
        "weights": "unit",
        "preprocessing": preprocessing,
        "population_encoding": "sorted JSONL arrays of patient_id, ISO prediction_date, integer label, then features in order",
    }


def scoring_spec_bytes(*, preprocessing: dict, family: str) -> bytes:
    spec = scoring_spec(preprocessing=preprocessing, family=family)
    return (json.dumps(spec, sort_keys=True, indent=2, allow_nan=False) + "\n").encode()


class ObjectReader(Protocol):
    def get(self, ref: ObjectPin) -> bytes: ...


def load_bundle(
    *, store: ObjectReader, report: dict, feature_schema: dict[str, str]
) -> tuple[dict, dict, dict, ObjectPin]:
    family = report["runtime"]["framework"]
    prefix = PREFIX.get(family)
    version = report["model_version_id"]
    if not prefix or not re.fullmatch(re.escape(prefix) + "-[0-9a-f]{64}", version):
        raise ValueError("The scoring adapter requires a digest-pinned model version.")
    artifacts = report["artifacts"]
    pin: ObjectPin = {
        "uri": artifacts["manifest_uri"],
        "generation": artifacts["manifest_generation"],
        "sha256": version.split("-")[-1],
    }
    objects = json.loads(store.get(pin))["objects"]
    parsed = {}
    for role in [
        "model",
        "preprocessing",
        "input_schema",
        "output_schema",
        "environment",
    ]:
        uri = (
            report["runtime"]["environment_uri"]
            if role == "environment"
            else artifacts[role + "_uri"]
        )
        if objects[role]["uri"] != uri:
            raise ValueError(f"The {role} URI differs from its pinned bundle.")
        parsed[role] = json.loads(store.get(objects[role]))
    model, prep = parsed["model"], parsed["preprocessing"]
    features = list(feature_schema)
    if (
        model["family"] != family
        or model["features"] != features
        or prep
        != {"columns": features, "operation": "select_numeric_features_in_order"}
        or parsed["input_schema"] != {"columns": feature_schema}
        or parsed["output_schema"] != {"columns": {"risk_score": "Float64"}}
        or parsed["environment"].get("framework") != family
    ):
        raise ValueError(
            "The fitted bundle differs from its model, preprocessing or schema contract."
        )
    return model, prep, objects, pin


def tree_probability(*, tree: dict, row: Sequence[float]) -> float:
    node = 0
    for _ in range(len(tree["left"])):
        if node < 0 or node >= len(tree["left"]):
            break
        if tree["left"][node] == -1:
            return tree["positive"][node]
        feature = tree["feature"][node]
        if not 0 <= feature < len(row):
            break
        # sklearn casts prediction inputs to float32 before applying float64 thresholds.
        value = struct.unpack("f", struct.pack("f", row[feature]))[0]
        node = (
            tree["left"][node]
            if value <= tree["threshold"][node]
            else tree["right"][node]
        )
    raise ValueError("Malformed random forest node or cycle.")


def risks(*, model: dict, rows: pl.DataFrame) -> list[float]:
    frame = rows.select(model["features"])
    family = model["family"]
    if family == "nearest-centroid" and model["risk_score"] == CENTROID_RULE:

        def distance(row: tuple, center: list[float]) -> float:
            return sum((x - c) ** 2 for x, c in zip(row, center, strict=True))

        scores = [
            distance(row, model["centers"]["0"]) - distance(row, model["centers"]["1"])
            for row in frame.iter_rows()
        ]
    elif (
        family == "random-forest"
        and model["risk_score"] == "positive_class_probability"
    ):
        trees = model["trees"]
        scores = [
            sum(tree_probability(tree=t, row=row) for t in trees) / len(trees)
            for row in frame.iter_rows()
        ]
    elif (
        family in {"xgboost", "catboost"}
        and model["risk_score"] == "positive_class_probability"
    ):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "model.json"
            path.write_text(json.dumps(model["native"], allow_nan=False))
            if family == "xgboost":
                import xgboost as xgb

                booster = xgb.Booster(params={"nthread": 1})
                booster.load_model(path)
                scores = booster.predict(
                    xgb.DMatrix(frame.to_numpy(), nthread=1)
                ).tolist()
            else:
                from catboost import CatBoostClassifier

                classifier = CatBoostClassifier()
                classifier.load_model(str(path), format="json")
                scores = classifier.predict_proba(frame.to_numpy(), thread_count=1)[
                    :, 1
                ].tolist()
    else:
        raise ValueError("No compatible scoring adapter for the fitted model.")
    if len(scores) != frame.height or not all(math.isfinite(score) for score in scores):
        raise ValueError("The model returned invalid risk scores.")
    if family != "nearest-centroid" and not all(0 <= score <= 1 for score in scores):
        raise ValueError("The scoring adapter requires positive-class probabilities.")
    return scores


def roc_auc(*, positives: list[float], negatives: list[float]) -> float:
    if not positives or not negatives:
        raise ValueError("ROC AUC needs both observed classes.")
    ordered = sorted(negatives)
    twice_wins = sum(
        bisect_left(ordered, s) + bisect_right(ordered, s) for s in positives
    )
    return twice_wins / (2 * len(positives) * len(negatives))


def score_auc(*, model: dict, rows: pl.DataFrame, target: str) -> float:
    labels = rows[target].to_list()
    if set(labels) != {0, 1}:
        raise ValueError("Expected both binary labels in the scoring partition.")
    scores = risks(model=model, rows=rows)
    return roc_auc(
        positives=[s for s, label in zip(scores, labels, strict=True) if label == 1],
        negatives=[s for s, label in zip(scores, labels, strict=True) if label == 0],
    )
