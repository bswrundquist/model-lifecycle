# /// script
# requires-python = ">=3.11"
# dependencies = ["google-cloud-storage==3.1.0"]
# ///
"""Resolve a pre-existing destination publication. No source read or data write."""

import json
import sys

from objects import GcsStore
from routing import resolve, same_pin, target_contract


def destination_inputs(destination, project, bound):
    """Check the publisher's complete destination-only registration and shard pins."""
    target, horizon = target_contract(project=project, inputs=bound)
    pins = dict(
        dataset=bound["dataset"],
        split=bound["assignment"],
        registration=bound["receipt"],
        input=bound["input"],
    )
    if not all(pin["uri"].startswith(destination.root + "/") for pin in pins.values()):
        raise ValueError("Every pin must be in the destination publication.")
    data, split, receipt, manifest = (
        json.loads(destination.get(pin)) for pin in pins.values()
    )
    if (
        data["project"] != project
        or data["target"] != target
        or data["prediction_horizon_days"] != horizon
        or manifest["target"] != target
        or manifest["features"] != data["features"]
        or manifest["format"] != "model-lifecycle-model-inputs/v1"
        or not all(
            same_pin(item["dataset"], pins["dataset"])
            for item in (receipt, split, manifest)
        )
        or not same_pin(manifest["assignment"], pins["split"])
        or not any(
            same_pin(a["manifest"], pins["split"]) for a in receipt["assignments"]
        )
    ):
        raise ValueError(
            "Destination publication, target or assignment does not match the binding."
        )
    if {obj["split"] for obj in manifest["objects"]} != {
        "training",
        "validation",
        "held_out_evaluation",
    }:
        raise ValueError("Destination must publish all three legacy roles.")
    for item in (data, split, manifest):
        for obj in item["objects"]:
            if not obj["uri"].startswith(destination.root + "/"):
                raise ValueError("Shard is outside the destination.")
            destination.get(obj)
    return pins


if __name__ == "__main__":
    project, stage, revision = sys.argv[1:]
    route = resolve(stage=stage, revision=revision)
    store = GcsStore.open(
        root=f"gs://{route['dataBucket']}/{project}", project=route["project"]
    )
    print(json.dumps(destination_inputs(store, project, route["horizons"][project])))
