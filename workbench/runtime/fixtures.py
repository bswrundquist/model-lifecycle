"""Explicit synthetic test publisher. No patient source or previous environment is read."""

from __future__ import annotations

from pathlib import Path

from pins import encode, publish, require, sha, slug

KINDS = {
    "binary": "simple_classification",
    "multiclass": "simple_multiclass_classification",
    "regression": "simple_regression",
    "temporal": "temporal_classification",
}


def prepare(root: Path, checkout: Path, request: dict) -> dict:
    import numpy as np
    import yaml
    from healthpipe.config import Config
    from healthpipe.data import load_data
    from healthpipe.splits import make_splits
    from healthpipe.synthetic import make_synthetic

    env = slug("environment", request["environment"])
    folder = root / "synthetic" / env
    namespace = env
    if "publication" in request:
        release = slug("publication", request["publication"])
        folder = folder / "versions" / release
        namespace = f"{env}::{release}"
    require(
        not request.get("horizonlessRegression") or "publication" in request,
        "Choose a new synthetic publication for a different target contract.",
    )
    # Independent stochastic populations, stable labels and disjoint identifier spaces.
    seed = int(sha(namespace.encode())[:8], 16)
    frame = make_synthetic(patients=1200, seed=seed)
    for col in ("patient_id", "encounter_id"):
        frame[col] = namespace + "-" + frame[col]
    # The binary outcome has one strong and one weaker risk factor. Age is independent.
    # The three approved feature sets test ranking, loss and ties without editing scores.
    rng = np.random.default_rng(seed + 1)
    risk = -2.9 + 0.85 * frame.prior_contacts + 0.38 * frame.marker.fillna(2.5)
    frame["admission_30d"] = np.where(rng.logistic(size=len(frame)) < risk, "admitted", "stable")
    shards = []
    for i, rows in enumerate((frame.iloc[: len(frame) // 2], frame.iloc[len(frame) // 2 :])):
        data = rows.to_parquet(index=False)
        uri = publish(root, str(folder / f"part-{i}.parquet"), data, "application/octet-stream")
        shards.append({"uri": uri, "sha256": sha(data)})
    manifest = encode({"schema_version": 1, "objects": shards})
    manifest_uri = publish(root, str(folder / "table.json"), manifest)
    datasets = {}
    for kind, entry in KINDS.items():
        native = yaml.safe_load((checkout / "pipelines" / entry / "components/train/config.yaml").read_text())
        native["input_uri"] = manifest_uri
        if kind == "regression" and request.get("horizonlessRegression"):
            native["horizon_days"] = None
        cfg = Config.model_validate(native)
        source, evidence = load_data(cfg)
        assigned = make_splits(source, cfg, evidence)
        payload = assigned.to_parquet(index=False)
        assignment = publish(root, str(folder / f"{kind}-roles.parquet"), payload, "application/octet-stream")
        fields = cfg.model_dump(
            mode="json",
            include={
                "task",
                "target",
                "class_order",
                "positive_class",
                "patient_id",
                "row_id",
                "numeric_features",
                "categorical_features",
                "excluded_columns",
                "subgroup_columns",
                "index_time",
                "feature_time",
                "label_time",
                "horizon_days",
                "split",
            },
        )
        fields["split"]["assignment_uri"] = assignment
        metadata = {
            "contractVersion": "lifecycle-publication/v1",
            "owner": "Synthetic test publisher",
            "sensitivity": "synthetic",
            "environment": env,
            "rows": len(source),
            "fingerprint": evidence["fingerprint"],
            "dataProject": request.get("dataProject", "synthetic-local"),
        }
        envelope = {
            **metadata,
            "approved": True,
            "inputUri": manifest_uri,
            "inputSha256": sha(manifest),
            "assignmentSha256": sha(payload),
            "roles": "healthpipe-five",
            "config": fields,
            "definition": cfg.card.outcome_definition,
            "population": cfg.card.population,
            "featureSets": {"weak": ["age"], "partial": ["marker"], "all": cfg.features},
            "coverage": [frame.index_time.min().isoformat(), frame.index_time.max().isoformat()],
            "schema": {field: str(dtype) for field, dtype in source.dtypes.items()},
        }
        encoded = encode(envelope)
        uri = publish(root, str(folder / f"{kind}.json"), encoded)
        datasets[kind] = {
            **metadata,
            "task": cfg.task,
            "target": cfg.target,
            "features": cfg.features,
            "split": cfg.split.strategy,
            "inputManifest": uri,
            "manifestSha256": sha(encoded),
        }
    return {"datasets": datasets}
