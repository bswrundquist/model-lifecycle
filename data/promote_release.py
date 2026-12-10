# /// script
# requires-python = ">=3.11"
# dependencies = ["google-cloud-storage==3.1.0"]
# ///
"""Copy the frozen training snapshot, split and training inputs to one release stage.

The destination gets everything a pipeline run needs to train and score there: the snapshot,
the split membership, a model-input manifest that points at its own copies, and a registration.
"""

import json
import sys

from pathlib import Path

from objects import GcsStore, document, sha
from relocate import publication_copy
from routing import resolve


APP = Path(__file__).resolve().parents[1]


def published_inputs(*, stage: str, project: str, training: dict) -> tuple[dict, dict]:
    """Find the registration and model-input manifest that published this exact snapshot and split."""
    registry = json.loads((APP / "infra/stage-bindings.json").read_bytes())
    for binding in [*registry["bindings"].values(), *registry.get("archive", {}).values()]:
        pins = binding.get("horizons", {}).get(project)
        if (
            binding["stage"] == stage
            and pins
            and pins["dataset"]["uri"] == training["snapshot_manifest_uri"]
            and pins["dataset"]["generation"] == training["snapshot_manifest_generation"]
            and pins["assignment"]["uri"] == training["split_manifest_uri"]
            and pins["assignment"]["generation"] == training["split_manifest_generation"]
        ):
            return pins["receipt"], pins["input"]
    raise ValueError(
        "The source split has no published training inputs. Publish them with "
        "manage.py publish-inputs before promoting."
    )


def promote(source, destination, training, split_bytes, receipt_pin=None, input_pin=None):
    assignment = json.loads(split_bytes)
    dataset = assignment["dataset"]
    if (
        dataset["uri"] != training["snapshot_manifest_uri"]
        or dataset["generation"] != training["snapshot_manifest_generation"]
        or "gcs-dataset-" + dataset["sha256"] != training["dataset_version_id"]
        or "gcs-split-" + assignment["id"] != training["split_version_id"]
    ):
        raise ValueError("The selected split and snapshot differ from the champion.")
    split = {
        "uri": training["split_manifest_uri"],
        "generation": training["split_manifest_generation"],
        "sha256": sha(split_bytes),
    }
    leaf, copy_snapshot, copy_split, _, _ = publication_copy(source, destination)
    relocated = copy_snapshot(dataset)
    new_id, membership = copy_split(
        {"id": assignment["id"], "manifest": split}, assignment, dataset, relocated
    )
    pins = {
        key: {field: ref[field] for field in ("uri", "generation", "sha256")}
        for key, ref in (("dataset", relocated), ("split", membership))
    }
    if receipt_pin is None:
        return pins
    inputs = json.loads(source.get(input_pin))
    original = json.loads(source.get(receipt_pin))
    entry = next(
        (a for a in original["assignments"] if a["id"] == assignment["id"]), None
    )
    if (
        not same(inputs["dataset"], dataset)
        or not same(inputs["assignment"], split)
        or not same(original["dataset"], dataset)
        or entry is None
    ):
        raise ValueError("The published training inputs differ from the champion's split.")
    old_id = assignment["id"]
    values = {
        **inputs,
        "dataset": relocated,
        "assignment": membership,
        "objects": [
            leaf(o, o["uri"].removeprefix(source.root + "/").replace(old_id, new_id))
            for o in inputs["objects"]
        ],
    }
    input_ref = destination.put(f"model_input_manifests/{new_id}.json", document(values))
    registration = {
        **original,
        "dataset": relocated,
        "snapshot": json.loads(destination.get(relocated)),
        "definition": leaf(original["definition"]),
        "patient_assignment": leaf(original["patient_assignment"])
        if original.get("patient_assignment")
        else original.get("patient_assignment"),
        "assignments": [{**entry, "id": new_id, "manifest": membership}],
    }
    content = document(registration)
    receipt_ref = destination.put(f"registrations/{sha(content)}.json", content)
    keep = ("uri", "generation", "sha256", "created_at")
    return {
        **pins,
        "input": {k: input_ref[k] for k in keep},
        "registration": {k: receipt_ref[k] for k in keep},
    }


def same(ref: dict, pin: dict) -> bool:
    return all(ref.get(key) == pin[key] for key in ("uri", "generation", "sha256"))


def main():
    project, stage, revision, destination_revision, training_json, *source_pins = sys.argv[1:]
    training = json.loads(training_json)
    source_stage = "qa" if stage == "prod" else "dev"
    origin = resolve(stage=source_stage, revision=revision, historical=stage == "qa")
    target = resolve(stage=stage, revision=destination_revision)
    source = GcsStore.open(root=f"gs://{origin['dataBucket']}/{project}", project=origin["project"])
    dest = GcsStore.open(root=f"gs://{target['dataBucket']}/{project}", project=target["project"])
    split_id = training["split_version_id"].removeprefix("gcs-split-")
    path = f"{project}/assignments/{split_id}/manifest.json"
    if training["split_manifest_uri"] != f"gs://{source.bucket.name}/{path}":
        raise ValueError("The selected split is outside the source project.")
    generation = int(training["split_manifest_generation"])
    raw = source.bucket.blob(path, generation=generation).download_as_bytes(if_generation_match=generation)
    if training.get("split_sha256") and sha(raw) != training["split_sha256"]:
        raise ValueError("QA split digest differs from its frozen receipt.")
    if source_pins:
        receipt_pin, input_pin = (json.loads(value) for value in source_pins)
    else:
        receipt_pin, input_pin = published_inputs(
            stage=source_stage, project=project, training=training
        )
    print(json.dumps(promote(source, dest, training, raw, receipt_pin, input_pin)))


if __name__ == "__main__":
    main()
