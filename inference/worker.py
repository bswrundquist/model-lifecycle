"""Score one pinned synthetic Dev snapshot, then verify the persisted BigQuery rows."""

import json
import math
import os
from datetime import date
from hashlib import sha256

from google.api_core.exceptions import BadRequest, Conflict
from google.cloud import bigquery
from objects import GcsStore, document


def pinned_json(pin, project):
    store = GcsStore.open(root=pin["uri"].rsplit("/", 1)[0], project=project)
    return json.loads(store.get(pin))


def predictor(release):
    read = lambda pin: pinned_json(pin, release["project"])
    pins = read(release["bundle"])["objects"]
    model = read(pins["model"])
    features = model["features"]
    if (
        release["modelVersion"] != "centroid-" + release["bundle"]["sha256"]
        or model["risk_score"]
        != "squared_distance_to_class_0_minus_squared_distance_to_class_1"
        or read(pins["preprocessing"])
        != {"operation": "select_numeric_features_in_order", "columns": features}
        or read(pins["input_schema"])["columns"] != dict.fromkeys(features, "Int32")
        or read(pins["output_schema"]) != {"columns": {"risk_score": "Float64"}}
    ):
        raise ValueError("Incompatible model bundle or preprocessing")

    def score(row):
        values = [row[f] for f in features]
        if any(type(v) is not int or not -(2**31) <= v < 2**31 for v in values):
            raise ValueError("Expected finite Int32 features")
        distances = [
            sum(
                (x - c) ** 2
                for x, c in zip(values, model["centers"][label], strict=True)
            )
            for label in ("0", "1")
        ]
        result = distances[0] - distances[1]
        if not math.isfinite(result):
            raise ValueError("Non-finite score")
        return result

    return score


def predictions(release, snapshot, score, execution):
    rows = []
    keys = set()
    for row in snapshot["rows"]:
        patient, day = row["patient_id"], row["prediction_date"]
        key = patient, day
        if (
            not patient
            or key in keys
            or day != release["predictionDate"]
            or date.fromisoformat(row["feature_cutoff_date"]) >= date.fromisoformat(day)
        ):
            raise ValueError("Invalid or duplicate patient-day or feature cutoff")
        keys.add(key)
        rows.append(
            {
                "patient_id": patient,
                "prediction_date": day,
                "risk_score": score(row),
                "model_version": release["modelVersion"],
                "horizon_days": 60,
                "snapshot_sha256": release["snapshot"]["sha256"],
                "image_digest": release["image"].split("@")[1],
                "execution_id": execution,
            }
        )
    if not rows or len(rows) != release["expected"]:
        raise ValueError("Snapshot count differs from release")
    return rows


def verify_rows(expected, stored):
    def keyed(rows):
        return {
            (r["patient_id"], str(r["prediction_date"])): (
                r["risk_score"],
                r["model_version"],
                r["horizon_days"],
                r["snapshot_sha256"],
                r["image_digest"],
            )
            for r in rows
        }

    left, right = keyed(expected), keyed(stored)
    if len(stored) != len(right) or left != right:
        raise ValueError(
            "BigQuery patient-days, scores, or release provenance differ from the snapshot"
        )
    return sha256(document([(*key, *right[key]) for key in sorted(right)])).hexdigest()


def run(release, execution):
    score = predictor(release)
    canary = release["canary"]
    actual = score(canary["features"])
    if not math.isclose(actual, canary["risk_score"], rel_tol=0, abs_tol=1e-12):
        raise ValueError("Known prediction differs from independent replay")
    rows = predictions(
        release, pinned_json(release["snapshot"], release["project"]), score, execution
    )
    bq = bigquery.Client(project=release["project"], location=release["region"])
    table = bq.get_table(release["table"])
    # A dedicated table for this immutable release and snapshot. WRITE_EMPTY is
    # atomic even if two executions see an empty table and submit concurrent loads.
    if not list(bq.list_rows(table, max_results=1)):
        config = bigquery.LoadJobConfig(
            schema=table.schema,
            write_disposition="WRITE_EMPTY",
            create_disposition="CREATE_NEVER",
        )
        try:
            bq.load_table_from_json(rows, table, job_config=config).result()
        except (BadRequest, Conflict):
            if not list(bq.list_rows(table, max_results=1)):
                raise
    stored = list(bq.list_rows(table))
    checksum = verify_rows(rows, stored)
    writers = {row["execution_id"] for row in stored}
    if len(writers) != 1 or not all(writers):
        raise ValueError("Output must belong to one atomic load")
    writer = writers.pop()
    receipt = {
        "execution": execution,
        "writer": writer,
        "expected": len(rows),
        "persisted": len(stored),
        "inserted": len(rows) if writer == execution else 0,
        "duplicates": 0,
        "sha256": checksum,
        "knownScore": actual,
        "snapshot": release["snapshot"]["sha256"],
        "image": release["image"],
        "modelVersion": release["modelVersion"],
        "table": release["table"],
    }
    store = GcsStore.open(root=release["receiptRoot"], project=release["project"])
    store.put(execution + ".json", document(receipt))
    print(json.dumps(receipt), flush=True)


if __name__ == "__main__":
    run(json.loads(os.environ["RELEASE_JSON"]), os.environ["CLOUD_RUN_EXECUTION"])
