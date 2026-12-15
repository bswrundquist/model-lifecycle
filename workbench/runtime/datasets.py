"""Approved data contract, validation and evaluation identity. No data preparation here."""

from __future__ import annotations

import hashlib
import io
import re
from dataclasses import dataclass
from datetime import datetime
from importlib.metadata import version
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

import numpy as np
import pandas as pd
from healthpipe.config import PARTITIONS, Config, Settings, Split
from healthpipe.data import SourceManifest, load_data
from healthpipe.splits import make_splits
from pins import (
    ContractError,
    cloud,
    digest,
    encode,
    read,
    require,
    safe_path,
    sha,
)
from pydantic import (
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    StrictStr,
    ValidationError,
)
from templates import checked_config, preset


class DataFields(Settings):
    task: Literal["binary", "multiclass", "regression"]
    target: str
    class_order: list[StrictStr | StrictInt | StrictBool] = Field(default_factory=list)
    positive_class: StrictStr | StrictInt | StrictBool | None = None
    patient_id: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
    row_id: str | None = None
    index_time: str | None = None
    feature_time: str | None = None
    label_time: str | None = None
    horizon_days: int | None = None
    numeric_features: list[str]
    categorical_features: list[str]
    excluded_columns: list[str] = Field(default_factory=list)
    subgroup_columns: list[str] = Field(default_factory=list)
    split: Split


class Publication(Settings):
    model_config = ConfigDict(
        extra="forbid", allow_inf_nan=False, validate_default=True, populate_by_name=True
    )
    contractVersion: Literal["lifecycle-publication/v1"]
    environment: str
    owner: str = Field(min_length=1, max_length=160)
    sensitivity: str = Field(min_length=1, max_length=64)
    dataProject: str = Field(min_length=1, max_length=64)
    approved: StrictBool
    rows: int = Field(gt=0)
    fingerprint: str = Field(pattern=r"^[a-f0-9]{64}$")
    inputUri: str
    inputSha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    assignmentSha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    roles: Literal["healthpipe-five", "legacy-three"]
    config: DataFields
    definition: str = Field(min_length=1, max_length=500)
    population: str = Field(min_length=1, max_length=500)
    coverage: tuple[datetime, datetime] | None
    columns: dict[str, str] = Field(alias="schema")
    featureSets: dict[str, list[str]] = Field(default_factory=dict)
    bridge: dict[str, str] | None = None


@dataclass
class Cohort:
    cfg: Config
    frame: pd.DataFrame
    assignment: pd.DataFrame
    source: dict
    dataset: dict
    split: dict
    basis: dict
    publication: Publication


def metadata_safe(value: str) -> bool:
    return not re.search(
        r"(?:[a-z]+://[^/\s]*@|[?&](?:x-goog-|x-amz-|sig|key=|token=)|-----BEGIN|Bearer\s+|"
        r"\b(?:secret|password|private_key|access_token)\s*[:=])",
        value,
        flags=re.IGNORECASE,
    )


def publication(root: Path, request: dict, *, legacy=False) -> Publication:
    manifest = safe_path(root, request["inputManifest"], pinned=True)
    checksum = request["manifestSha256"]
    require(
        isinstance(checksum, str) and re.fullmatch(r"[a-f0-9]{64}", checksum), "Publication digest required."
    )
    payload, _ = read(root, manifest, checksum)
    try:
        published = Publication.model_validate_json(payload)
    except ValidationError as exc:
        field = ".".join(map(str, exc.errors(include_input=False)[0]["loc"]))
        raise ContractError(f"Invalid or missing approved publication field: {field}.") from None
    require(
        metadata_safe(published.model_dump_json()),
        "Publication cannot contain credentials or signed links.",
    )
    require(
        published.approved and published.environment == request["environment"],
        "The publisher must approve this exact destination environment.",
    )
    require(
        published.roles == ("legacy-three" if legacy else "healthpipe-five"),
        "Healthpipe needs five named roles. Use the audited group-only validation bridge or republish.",
    )
    require(
        published.config.task == request["task"] and published.config.target == request["target"],
        "Approved target or task differs from the logical model.",
    )
    require(
        not request.get("dataProject") or published.dataProject == request["dataProject"],
        "The approved dataset owner project differs from this binding.",
    )
    require(
        not request.get("fingerprint") or published.fingerprint == request["fingerprint"],
        "Dataset fingerprint differs from the registered publication.",
    )
    cfg = published.config
    require(
        all(type(label) is not int or abs(label) < 2**53 for label in cfg.class_order),
        "Use consistently typed string labels for classes outside the safe integer range.",
    )
    require(cfg.split.assignment_uri, "Pin the destination role assignment before fitting.")
    if cfg.split.strategy != "group":
        require(
            cfg.feature_time and cfg.label_time and cfg.split.as_of and cfg.index_time,
            "Temporal approval requires prediction, feature and label times plus an as-of date.",
        )
    if cfg.index_time:
        require(
            published.coverage and all(t.tzinfo for t in published.coverage),
            "Supply an approved time window with timezone-aware bounds.",
        )
    return published


def scoped_input(root: Path, request: dict, uri: str, *, separate_generation=False) -> None:
    safe_path(root, uri, pinned=not separate_generation)
    parent = request["inputManifest"]
    require(cloud(uri) == cloud(parent), "Publication and inputs must use the same storage boundary.")
    if cloud(parent):
        allowed = {urlsplit(parent).netloc, *request.get("inputBuckets", [])}
        require(urlsplit(uri).netloc in allowed, "Unapproved input bucket. Check destination IAM bindings.")
    else:
        require(
            Path(uri).is_relative_to(Path(parent).parent), "Input outside the approved publication directory."
        )


def source_manifest(root: Path, request: dict, item: Publication) -> SourceManifest:
    scoped_input(root, request, item.inputUri)
    scoped_input(root, request, item.config.split.assignment_uri)
    require(
        urlsplit(item.inputUri).path.endswith(".json"), "Supply an ordered Healthpipe JSON shard manifest."
    )
    table, _ = read(root, item.inputUri, item.inputSha256)
    try:
        shards = SourceManifest.model_validate_json(table)
    except ValidationError:
        raise ContractError(
            "Invalid Healthpipe shard manifest. Supply ordered, pinned Parquet objects."
        ) from None
    for obj in shards.objects:
        scoped_input(root, request, obj.uri, separate_generation=obj.generation is not None)
        require(obj.sha256, "Every Parquet shard requires an approved SHA-256.")
        embedded = urlsplit(obj.uri).fragment
        require(
            not embedded or obj.generation is None or str(obj.generation) == embedded,
            "Conflicting shard generations.",
        )
    return shards


def source_catalog(root: Path, request: dict) -> dict:
    """Inspect approved metadata only. Never read assignments, Parquet rows or fitted objects."""
    item = publication(root, request)
    cfg = item.config
    require(
        item.rows == request["rows"] and item.owner == request["owner"]
        and item.sensitivity == request["sensitivity"] and cfg.split.strategy == request["split"]
        and cfg.numeric_features + cfg.categorical_features == request["features"],
        "Publication metadata differs from its registration. Review the approved revision.",
    )
    shards = source_manifest(root, request, item)
    return {
        "schema": item.columns,
        "coverage": item.model_dump(mode="json", include={"coverage"})["coverage"],
        "definition": item.definition,
        "population": item.population,
        "rowKey": cfg.row_id or "source_fingerprint + row_position",
        "groupKey": cfg.patient_id,
        "table": item.inputUri,
        "tableSha256": item.inputSha256,
        "assignment": cfg.split.assignment_uri,
        "assignmentSha256": item.assignmentSha256,
        "shards": [
            {"uri": obj.uri if not obj.generation or "#" in obj.uri else f"{obj.uri}#{obj.generation}",
             "sha256": obj.sha256}
            for obj in shards.objects
        ],
    }


def validate_sources(root: Path, request: dict, item: Publication, cfg: Config) -> tuple:
    source_manifest(root, request, item)
    assignment_uri = cfg.split.assignment_uri
    require(assignment_uri == item.config.split.assignment_uri, "Assignment differs from the publication.")
    payload, _ = read(root, assignment_uri, item.assignmentSha256, limit=512 << 20)
    saved = pd.read_parquet(io.BytesIO(payload))
    require(
        "row_position" in saved and saved.row_position.tolist() == list(range(item.rows)),
        "Assignments must preserve exact ordered source positions. Republish in source order.",
    )
    try:
        frame, source = load_data(cfg)
    except ValueError as exc:
        # Data validation never exposes raw source values in API responses.
        known = (
            "Features unavailable",
            "Outcome availability",
            "Duplicate row identifiers",
            "Input bytes do not match",
            "Unexpected target",
            "Missing outcomes",
            "Parquet shards require identical",
            "Duplicate source object",
        )
        detail = (
            str(exc)
            if str(exc).startswith(known)
            else "Check ordered shard hashes, schema, labels and feature types."
        )
        raise ContractError(f"Destination data failed validation. {detail}") from None
    require(
        source["fingerprint"] == item.fingerprint
        and source["rows"] == item.rows
        and source["manifest"]["sha256"] == item.inputSha256,
        "Ordered dataset identity differs from approval.",
    )
    require(
        {key: str(dtype) for key, dtype in frame.dtypes.items()} == item.columns,
        "Parquet schema differs from the publisher's normalized column types.",
    )
    if cfg.index_time:
        lower, upper = item.coverage
        series = frame[cfg.index_time]
        require(
            series.min() >= lower and series.max() <= upper, "Data fall outside the published time window."
        )
    return frame, source, saved


def apply_operating_rule(native: dict, rule: dict) -> None:
    """Allow only the selected policy's native controls. The pipeline owns selection."""
    require(isinstance(rule, dict), "Expected an operating policy object.")
    if native["task"] == "multiclass":
        expected = {"min_confidence"}
    else:
        require(native["task"] == "binary", "Regression has no probability threshold.")
        name = rule.get("deployment")
        require(isinstance(name, str), "Select a binary operating policy.")
        controls = {
            "fixed": {"fixed"},
            "min_cost": {"fp_cost", "fn_cost"},
            "best_f_beta": {"beta"},
            "precision_at_min_recall": {"min_recall"},
            "recall_at_min_precision": {"min_precision"},
            "recall_at_max_alert_rate": {"max_alert_rate"},
        }
        expected = {"deployment"} | controls.get(name, set())
    require(set(rule) == expected, "Supply exactly the parameters of the selected operating policy.")
    for key in expected - {"deployment"}:
        value = rule[key]
        require(type(value) in (int, float) and np.isfinite(value), "Expected a finite numeric policy value.")
    if rule.get("deployment") == "min_cost":
        require(max(rule["fp_cost"], rule["fn_cost"]) > 0, "At least one error cost must be positive.")
    native.setdefault("thresholds", {}).update(rule)


def configure(checkout: Path, request: dict, item: Publication) -> Config:
    native = preset(checkout, request["entryPoint"])
    require(native["task"] == item.config.task, "Pipeline and approved dataset task differ.")
    temporal_entry = native.get("split", {}).get("strategy") == "group_temporal"
    group_time = item.config.split.strategy == "group_temporal"
    require(
        temporal_entry == group_time,
        "For a baseline patient-and-time split use temporal_classification and its approved assignments.",
    )
    props = item.config.model_dump(mode="json")
    available = props["numeric_features"] + props["categorical_features"]
    features = request.get("features")
    if features is not None and request.get("featureSet"):
        require(
            features == item.featureSets.get(request["featureSet"]),
            "Explicit features conflict with the named feature set. Review the approved selection.",
        )
    if features is None:
        key = request.get("featureSet", "all")
        features = item.featureSets.get(key, available if key == "all" else None)
    require(
        isinstance(features, list)
        and features
        and all(name in available for name in features)
        and features == [f for f in available if f in features],
        "The feature set must be a nonempty ordered subset of the destination allowlist.",
    )
    for group in ("numeric_features", "categorical_features"):
        props[group] = [f for f in props[group] if f in features]
    native.update(
        props,
        input_uri=item.inputUri,
        artifact_uri=request["artifactUri"],
        project=request["model"],
        name=request["environment"],
    )
    native["resources"] = {"cpu": request["resources"]["cpu"], "memory_gb": request["resources"]["memory"]}
    require(type(request["budget"]) is int, "Trial budget must be an integer.")
    native["search"]["budget"] = request["budget"]
    if "operatingRule" in request:
        apply_operating_rule(native, request["operatingRule"])
    native.setdefault("card", {}).update(
        population=item.population,
        intended_use=f"Retrospective evaluation of {item.config.target}",
        outcome_definition=item.definition,
        limitations=(
            "Synthetic exercise only. No clinical validity is established."
            if item.sensitivity == "synthetic"
            else "External validity, label construction and intended-use approval are independently reviewed."
        ),
    )
    return checked_config(native)


def evaluation_basis(frame, cfg, assigned, item, checkout):
    test = frame.loc[assigned.split == "test"]
    cols = [cfg.patient_id, cfg.row_id, cfg.index_time, cfg.target]
    # Preserve every label bit and nanosecond. DataFrame.to_json rounds decimal
    # values, potentially merging distinct cohorts with near-equal regression labels.
    identity = hashlib.sha256()

    def scalar(value):
        if isinstance(value, pd.Timestamp):
            return value.isoformat()
        return value.item() if isinstance(value, np.generic) else value

    for row in test[[c for c in cols if c]].itertuples(index=False, name=None):
        identity.update(encode([scalar(v) for v in row]))
        identity.update(b"\n")
    data = {
        "contractVersion": item.contractVersion,
        "task": cfg.task,
        "target": cfg.target,
        "definition": item.definition,
        "horizonDays": cfg.horizon_days,
        "population": item.population,
        "observationKey": cfg.row_id or "source_fingerprint + row_position",
        "cohortSha256": identity.hexdigest(),
        "rows": len(test),
        "patients": int(test[cfg.patient_id].nunique()),
        "classOrder": cfg.class_order,
        "positiveClass": cfg.positive_class,
        "weights": "uniform per observation",
        "operatingRule": {
            "binary": "own frozen inclusive threshold",
            "multiclass": "argmax, first declared class breaks ties, own frozen review policy",
            "regression": "point prediction, own frozen interval where available",
        }[cfg.task],
        "metricImplementation": {
            "source": "healthpipe.metrics",
            "scikitLearn": version("scikit-learn"),
            "metricsSha256": sha((checkout / "src/healthpipe/metrics.py").read_bytes()),
            "thresholdsSha256": sha((checkout / "src/healthpipe/thresholds.py").read_bytes()),
            "beta": cfg.thresholds.beta,
            "fpCost": cfg.thresholds.fp_cost,
            "fnCost": cfg.thresholds.fn_cost,
            "mapeMinAbsTarget": cfg.mape_min_abs_target,
        },
        "window": (
            [test[cfg.index_time].min().isoformat(), test[cfg.index_time].max().isoformat()]
            if cfg.index_time
            else None
        ),
        "exclusions": assigned.exclusion_reason[assigned.split == "excluded"].value_counts().to_dict(),
    }
    if cfg.task == "binary":
        data["positives"] = int(test[cfg.target].eq(cfg.positive_class).sum())
    if not cfg.row_id:
        data["positionHash"] = digest(
            [item.fingerprint, assigned.loc[assigned.split == "test", "row_position"].tolist()]
        )
    return {**data, "id": digest(data)}


def roles(cfg: Config, assigned: pd.DataFrame) -> list:
    stats = []
    for role, used, meaning in (
        ("train", True, "Fit preprocessing and candidate estimators"),
        ("tune", True, "Score search trials and select the winner"),
        (
            "calibration",
            cfg.calibration.method != "none" or cfg.interval_alpha is not None,
            "Calibrate probabilities or freeze patient-block interval radius",
        ),
        (
            "threshold",
            cfg.task != "regression",
            "Select binary policy or inspect multiclass one-vs-rest cutpoints",
        ),
        ("test", True, "Evaluate frozen model and policies"),
    ):
        rows = assigned[assigned.split == role]
        stats.append(
            {
                "name": role,
                "used": used,
                "meaning": meaning if used else "Reserved, unused by this recipe",
                "rows": len(rows),
                "patients": int(rows[cfg.patient_id].nunique()),
            }
        )
    return stats


def identities(source: dict) -> dict:
    """The native archive uses Python integer generations. Never send them as JSON numbers."""

    def normalize(obj):
        return {**obj, "generation": str(obj["generation"]) if obj["generation"] is not None else None}

    return {"manifest": normalize(source["manifest"]), "shards": list(map(normalize, source["objects"]))}


def cohort(root: Path, checkout: Path, request: dict) -> Cohort:
    item = publication(root, request)
    cfg = configure(checkout, request, item)
    frame, source, saved = validate_sources(root, request, item, cfg)
    if item.bridge is not None:
        from bridge import verify_bridge

        verify_bridge(root, request, item, frame, saved)
    try:
        assigned = make_splits(frame, cfg, source)
    except ValueError as exc:
        if str(exc).startswith(
            ("Assignment", "Invalid split", "Patient appears", "Inadequate support", "Every excluded")
        ):
            raise ContractError(str(exc)) from None
        raise ContractError(
            "Failed split validation. Check role identity, support and time windows."
        ) from None
    require(
        set(assigned.split.unique()) <= {*PARTITIONS, "excluded"} and saved.split.equals(assigned.split),
        "Role mapping differs from the approved assignment.",
    )
    if cfg.interval_alpha:
        count = assigned.loc[assigned.split == "calibration", cfg.patient_id].nunique()
        require(
            (count + 1) * (1 - cfg.interval_alpha) <= count,
            "Increase distinct calibration patients before estimating prediction intervals.",
        )
    if cfg.calibration.method != "none":
        counts = frame.loc[assigned.split == "calibration", cfg.target].value_counts()
        require(
            min(counts.get(c, 0) for c in cfg.class_order) >= 2,
            "Calibration requires at least two observations per class.",
        )
    basis = evaluation_basis(frame, cfg, assigned, item, checkout)
    dataset = {
        **item.model_dump(
            mode="json",
            include={
                "owner",
                "sensitivity",
                "fingerprint",
                "rows",
                "environment",
                "dataProject",
                "contractVersion",
                "definition",
                "coverage",
            },
        ),
        **identities(source),
        "features": cfg.features,
        "rowKey": basis["observationKey"],
        "task": cfg.task,
        "target": cfg.target,
        "split": cfg.split.strategy,
        "schema": item.columns,
        "inputManifest": request["inputManifest"],
        "manifestSha256": request["manifestSha256"],
    }
    split = {
        "id": item.assignmentSha256,
        "uri": cfg.split.assignment_uri,
        "roles": roles(cfg, assigned),
        "strategy": cfg.split.strategy,
        "policy": cfg.split.model_dump(mode="json"),
        "bridge": item.bridge,
        "exclusions": basis["exclusions"],
        "returningPatients": "permitted by date" if cfg.split.strategy == "temporal" else "disjoint",
    }
    return Cohort(cfg, frame, assigned, source, dataset, split, basis, item)
