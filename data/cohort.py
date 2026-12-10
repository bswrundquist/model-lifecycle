"""Synthetic patient-date observations, split assignment, and independent checks."""

import hashlib
import io
from datetime import date, timedelta
from itertools import combinations, pairwise
from typing import Any

import polars as pl

KEY = ["patient_id", "prediction_date"]
FEATURES = [
    "age_years",
    "chronic_conditions",
    "outpatient_visits_90d",
    "ed_visits_30d",
    "admissions_90d",
]
TARGET = "hospitalized_30d"
HORIZON = 30
ROLES = ["training", "validation", "held_out_evaluation"]
STRATEGIES = ["patient", "time", "patient_time"]
SCHEMA = {
    "patient_id": pl.String,
    "prediction_date": pl.Date,
    "feature_cutoff_date": pl.Date,
    **{name: pl.Int32 for name in FEATURES},
    "label_available_date": pl.Date,
    TARGET: pl.Int8,
}


def target_column(horizon: int) -> str:
    if type(horizon) is not int or horizon < 1:
        raise ValueError("Choose a positive whole number of days for the hospitalization horizon.")
    return f"hospitalized_{horizon}d"


def schema_for(horizon: int) -> dict:
    return {
        **{k: v for k, v in SCHEMA.items() if k != TARGET},
        target_column(horizon): pl.Int8,
    }


def patient_roster(patients: int) -> pl.LazyFrame:
    return (
        pl.DataFrame({"number": range(1, patients + 1)})
        .lazy()
        .with_columns(
            patient_id=pl.concat_str(
                [pl.lit("SYN-"), pl.col("number").cast(pl.String).str.pad_start(6, "0")]
            ),
            age_years=(18 + pl.col("number").hash(seed=51) % 68).cast(pl.Int32),
            chronic_conditions=(pl.col("number").hash(seed=16) % 6).cast(pl.Int32),
        )
    )


def daily_events(start: date, end: date, patients: int) -> pl.LazyFrame:
    """The underlying visit history shared by model observations and encounter files."""
    if patients < 1 or end < start:
        raise ValueError("Use a positive patient count and an ordered date range.")
    days = pl.DataFrame({"prediction_date": pl.date_range(start, end, eager=True)})

    def uniform(seed: int) -> pl.Expr:
        return (pl.struct(KEY).hash(seed=seed) % 1000000) / 1000000

    return (
        patient_roster(patients)
        .join(days.lazy(), how="cross")
        .sort(KEY)
        .with_columns(
            admission=(
                uniform(104)
                < 0.0007
                + pl.col("chronic_conditions") * 0.0013
                + pl.col("age_years") / 100000
            ).cast(pl.Int32),
            outpatient=(
                uniform(29) < 0.032 + pl.col("chronic_conditions") * 0.006
            ).cast(pl.Int32),
            emergency=(uniform(33) < 0.004 + pl.col("chronic_conditions") * 0.002).cast(
                pl.Int32
            ),
        )
    )


def synthetic(
    start: date,
    end: date,
    patients: int,
    labels_through: date,
    *,
    horizon: int = HORIZON,
) -> pl.DataFrame:
    """Exactly the same patient and civil day have the same history in every batch."""
    if patients < 1 or end < start:
        raise ValueError("Use a positive patient count and an ordered date range.")

    def history(column: str, days: int) -> pl.Expr:
        return (
            pl.col(column).rolling_sum(days).shift(1).over("patient_id").cast(pl.Int32)
        )

    return (
        daily_events(
            start - timedelta(days=90), end + timedelta(days=horizon), patients
        )
        .with_columns(
            outpatient_visits_90d=history("outpatient", 90),
            ed_visits_30d=history("emergency", 30),
            admissions_90d=history("admission", 90),
            feature_cutoff_date=pl.col("prediction_date") - pl.duration(days=1),
            label_available_date=pl.col("prediction_date") + pl.duration(days=horizon),
            future_admissions=pl.col("admission")
            .rolling_sum(horizon)
            .shift(-horizon)
            .over("patient_id"),
        )
        .filter(
            pl.col("prediction_date").is_between(start, end),
            (pl.col("prediction_date").cast(pl.Int32) + pl.col("number"))
            % (1 + pl.col("number") % 4)
            == 0,
        )
        .with_columns(
            pl.when(pl.col("label_available_date") <= labels_through)
            .then((pl.col("future_admissions") > 0).cast(pl.Int8))
            .otherwise(None)
            .alias(target_column(horizon))
        )
        .select(*schema_for(horizon))
        .sort(KEY)
        .collect()
    )


def parquet(frame: pl.DataFrame) -> bytes:
    buf = io.BytesIO()
    frame.write_parquet(buf, compression="zstd", statistics=True)
    return buf.getvalue()


def read_parquet(data: bytes) -> pl.DataFrame:
    return pl.read_parquet(io.BytesIO(data))


def validate(
    frame: pl.DataFrame, labels_through: date, *, horizon: int = HORIZON
) -> None:
    target = target_column(horizon)
    schema = schema_for(horizon)
    if frame.schema != pl.Schema(schema):
        raise ValueError(
            f"Expected columns and types {schema}. Received {frame.schema}."
        )
    if not frame.height or frame.select(KEY).is_duplicated().any():
        raise ValueError(
            "The batch must be nonempty with one row per patient_id and prediction_date."
        )
    required = [c for c in schema if c != target]
    invalid = (
        pl.any_horizontal(pl.col(c).is_null() for c in required)
        | (pl.col("patient_id").str.strip_chars() != pl.col("patient_id"))
        | (pl.col("patient_id") == "")
        | (pl.col("feature_cutoff_date") >= pl.col("prediction_date"))
        | (
            pl.col("label_available_date")
            != pl.col("prediction_date") + pl.duration(days=horizon)
        )
        | (~pl.col(target).is_in([0, 1])).fill_null(False)
        | (
            (pl.col("label_available_date") > labels_through)
            & pl.col(target).is_not_null()
        )
        | pl.any_horizontal(pl.col(c) < 0 for c in FEATURES)
    )
    if frame.filter(invalid).height:
        raise ValueError(
            "Invalid patient, features, cutoff, binary label, or label maturity. Fix the batch before ingestion."
        )


def merge_day(
    old: pl.DataFrame,
    incoming: pl.DataFrame,
    corrections: bool,
    *,
    horizon: int = HORIZON,
) -> pl.DataFrame:
    matched = incoming.join(old, on=KEY, how="inner", suffix="_old", validate="1:1")
    target = target_column(horizon)
    fields = [c for c in schema_for(horizon) if c not in KEY and c != target]
    changed = pl.any_horizontal(pl.col(c) != pl.col(c + "_old") for c in fields)
    # Filling a previously unknown outcome is a normal update. Rewriting known data is explicit.
    relabel = pl.col(target + "_old").is_not_null() & ~pl.col(target).eq_missing(
        pl.col(target + "_old")
    )
    if not corrections and matched.filter(changed | relabel).height:
        raise ValueError(
            "Existing key has conflicting values. Use --correct after reviewing the correction."
        )
    return pl.concat(
        [old.join(incoming.select(KEY), on=KEY, how="anti"), incoming]
    ).sort(KEY)


def profile(frame: pl.DataFrame, *, horizon: int = HORIZON) -> dict[str, Any]:
    dates = frame["prediction_date"]
    known = frame[target_column(horizon)].drop_nulls()
    return {
        "rows": frame.height,
        "patients": frame["patient_id"].n_unique(),
        "distinct_keys": frame.select(KEY).unique().height,
        "start": dates.min().isoformat(),
        "end": dates.max().isoformat(),
        "days": dates.n_unique(),
        "positive_labels": known.sum(),
        "mature_labels": known.len(),
        "unknown_labels": frame.height - known.len(),
        "positive_rate": known.mean(),
        "feature_ranges": {c: [frame[c].min(), frame[c].max()] for c in FEATURES},
        "null_counts": frame.null_count().row(0, named=True),
        "monthly": frame.group_by(
            pl.col("prediction_date").dt.strftime("%Y-%m").alias("month")
        )
        .agg(
            rows=pl.len(),
            patients=pl.col("patient_id").n_unique(),
            positives=pl.col(target_column(horizon)).sum(),
        )
        .sort("month")
        .to_dicts(),
    }


def windows(policy: dict) -> dict[str, tuple[date, date]]:
    ranges = {r: tuple(map(date.fromisoformat, policy["windows"][r])) for r in ROLES}
    for role, (start, end) in ranges.items():
        if end < start:
            raise ValueError(f"Reversed {role} window.")
    for earlier, later in pairwise(ROLES):
        if (
            ranges[earlier][1]
            + timedelta(days=policy.get("prediction_horizon_days", HORIZON))
            >= ranges[later][0]
        ):
            raise ValueError(
                "Allow the prediction horizon for the earlier partition's labels to mature before the next window."
            )
    return ranges


def patient_map(frame: pl.DataFrame, policy: dict) -> pl.DataFrame:
    patients = frame["patient_id"].unique().sort()
    train, val = policy["training_basis_points"], policy["validation_basis_points"]
    if not (
        isinstance(train, int)
        and isinstance(val, int)
        and train > 0
        and val > 0
        and train + val < 10000
    ):
        raise ValueError(
            "Set positive integer basis-point shares summing to less than 10000 for training and validation."
        )
    salt = policy["patient_salt"]
    if not isinstance(salt, str) or not salt:
        raise ValueError("Supply a stable nonempty patient assignment salt.")

    def role(patient: str) -> str:
        digest = hashlib.sha256((salt + "\0" + patient).encode("utf-8")).digest()
        bucket = int.from_bytes(digest[:8], "big") % 10000
        return (
            "training"
            if bucket < train
            else "validation"
            if bucket < train + val
            else "held_out_evaluation"
        )

    return pl.DataFrame(
        {
            "patient_id": patients,
            "patient_role": [role(patient) for patient in patients],
        }
    )


def assign(
    frame: pl.DataFrame, patients: pl.DataFrame, policy: dict, strategy: str
) -> pl.DataFrame:
    if strategy not in STRATEGIES:
        raise ValueError("Unknown split strategy.")
    target = target_column(policy.get("prediction_horizon_days", HORIZON))
    ranges = windows(policy)
    temporal = pl.lit("excluded")
    for role, (start, end) in ranges.items():
        temporal = (
            pl.when(pl.col("prediction_date").is_between(start, end))
            .then(pl.lit(role))
            .otherwise(temporal)
        )
    reason = pl.when(pl.col(target).is_null()).then(pl.lit("pending_label"))
    if strategy != "patient":
        reason = reason.when(pl.col("time_role") == "excluded").then(
            pl.lit("outside_windows")
        )
    if strategy == "patient_time":
        reason = reason.when(pl.col("patient_role") != pl.col("time_role")).then(
            pl.lit("patient_window_mismatch")
        )
    return (
        frame.lazy()
        .select(*KEY, target)
        .join(patients.lazy(), on="patient_id", how="left", validate="m:1")
        .with_columns(time_role=temporal)
        .with_columns(reason=reason.otherwise(pl.lit("")))
        .with_columns(
            split=pl.when(pl.col("reason") != "")
            .then(pl.lit("excluded"))
            .otherwise(pl.col("patient_role" if strategy == "patient" else "time_role"))
        )
        .select(*KEY, "split", "reason")
        .sort(KEY)
        .collect()
    )


def audit(
    frame: pl.DataFrame, members: pl.DataFrame, policy: dict, strategy: str
) -> dict:
    target = target_column(policy.get("prediction_horizon_days", HORIZON))
    if members.height != frame.height or members.select(KEY).is_duplicated().any():
        raise ValueError(
            "Membership count or uniqueness differs from the registered observations."
        )
    joined = frame.join(members, on=KEY, how="inner", validate="1:1")
    if joined.height != frame.height or set(joined["split"].unique()) - {
        *ROLES,
        "excluded",
    }:
        raise ValueError("Unmatched keys or unknown partitions.")
    included = joined.filter(pl.col("split") != "excluded")
    if included[target].null_count():
        raise ValueError("A partition includes an unknown label.")
    parts = {r: included.filter(pl.col("split") == r) for r in ROLES}
    counts = {}
    overlaps = {}
    date_overlaps = {}
    for r, part in parts.items():
        if not part.height:
            raise ValueError(f"{r} is empty. Register more data or choose new windows.")
        if strategy != "patient":
            start, end = windows(policy)[r]
            if part.filter(~pl.col("prediction_date").is_between(start, end)).height:
                raise ValueError(
                    "A partition contains dates outside its assigned window."
                )
        counts[r] = {
            "rows": part.height,
            "patients": part["patient_id"].n_unique(),
            "positives": part[target].sum(),
            "first_date": str(part["prediction_date"].min()),
            "last_date": str(part["prediction_date"].max()),
            "last_label_date": str(part["label_available_date"].max()),
        }
    for a, b in combinations(ROLES, 2):
        pair = a + "__" + b
        overlaps[pair] = len(set(parts[a]["patient_id"]) & set(parts[b]["patient_id"]))
        date_overlaps[pair] = len(
            set(parts[a]["prediction_date"]) & set(parts[b]["prediction_date"])
        )
        if strategy != "time" and overlaps[pair]:
            raise ValueError(f"Patient leakage between {a} and {b}.")
        if (
            strategy != "patient"
            and counts[a]["last_label_date"] >= counts[b]["first_date"]
        ):
            raise ValueError(f"Outcome window leakage between {a} and {b}.")
    return {
        "counts": counts,
        "row_key_overlap": 0,
        "shared_patients": overlaps,
        "shared_prediction_dates": date_overlaps,
        "excluded_rows": joined.height - included.height,
        "exclusions": joined.filter(pl.col("split") == "excluded")
        .group_by("reason")
        .len()
        .sort("reason")
        .to_dicts(),
    }
