# /// script
# requires-python = ">=3.11"
# dependencies = ["polars==1.27.1","google-cloud-storage==3.1.0"]
# ///
"""Check mirrored holdouts against their source pins and publish reproducible comparisons."""

import json
from concurrent.futures import ThreadPoolExecutor

import polars as pl
from cohort import read_parquet
from objects import GcsStore, document, sha
from population import population_digest
from registration import pin
from routing import ROOT


def inspect(*, binding: dict, model: str) -> dict:
    refs = binding["horizons"][model]
    store = GcsStore.open(
        root=f"gs://{binding['dataBucket']}/{model}", project=binding["project"]
    )
    receipt = json.loads(store.get(refs["receipt"]))
    inputs = json.loads(store.get(refs["input"]))
    assignment = json.loads(store.get(refs["assignment"]))
    if (
        receipt["dataset"] != refs["dataset"]
        or inputs["dataset"] != refs["dataset"]
        or assignment["dataset"] != refs["dataset"]
    ):
        raise ValueError("Publication chain differs from the approved dataset.")
    source = receipt["snapshot"]
    held = pl.concat(
        [
            read_parquet(store.get(f))
            for f in inputs["objects"]
            if f["split"] == "held_out_evaluation"
        ]
    )
    target, features = source["target"], source["features"]
    membership = next(
        f for f in assignment["objects"] if f["split"] == "held_out_evaluation"
    )
    keys = (
        read_parquet(store.get(membership))
        .select("patient_id", "prediction_date")
        .sort("patient_id", "prediction_date")
    )
    if not keys.equals(held.select(keys.columns).sort(keys.columns)):
        raise ValueError("The scored rows differ from the pinned membership.")
    return {
        "dataset": "gcs-dataset-" + refs["dataset"]["sha256"],
        "split": "gcs-split-" + assignment["id"],
        "receipt": pin(refs["receipt"]),
        "input": pin(refs["input"]),
        "contract": {
            "target": target,
            "features": features,
            "schema": source["schema"],
            "horizon": source["prediction_horizon_days"],
            "policyDigest": receipt["definition"]["sha256"],
            "membership": {f["split"]: f["sha256"] for f in assignment["objects"]},
            "partitions": [(x["split"], x["sha256"]) for x in inputs["objects"]],
            "audit": assignment["audit"],
            "weights": "unit",
            "preprocessing": "select_numeric_features_in_order",
            "population": population_digest(
                frame=held, features=features, target=target
            ),
        },
    }


def main() -> None:
    config = json.loads((ROOT / "infra/stage-bindings.json").read_bytes())["bindings"]
    records = []
    for model in config["dev-shared"]["horizons"]:
        source = inspect(binding=config["dev-shared"], model=model)

        def check(stage: str, *, model: str = model, source: dict = source) -> dict:
            binding = config[stage + "-standalone"]
            result = inspect(binding=binding, model=model)
            if source["contract"] != result["contract"]:
                raise ValueError(
                    "The relocated population, partitions or feature contract changed."
                )
            local = source["contract"]
            record = {
                "stage": stage,
                "model": model,
                "source": {k: v for k, v in source.items() if k != "contract"},
                "destination": {k: v for k, v in result.items() if k != "contract"},
                "contract": local,
                "status": "verified bytes; owner approval pending",
            }
            raw = document(record)
            store = GcsStore.open(
                root=f"gs://{binding['dataBucket']}/{model}", project=binding["project"]
            )
            evidence = store.put(f"relocations/population-{sha(raw)}.json", raw)
            return {
                "model": model,
                "stage": stage,
                "population": local["population"],
                "counts": local["audit"]["counts"]["held_out_evaluation"],
                "source": source["split"],
                "destination": result["split"],
                "evidence": pin(evidence),
            }

        with ThreadPoolExecutor(3) as pool:
            records.extend(pool.map(check, ("dev", "qa", "prod")))
    (ROOT / "infra/migration/populations.json").write_bytes(document(records))


if __name__ == "__main__":
    main()
