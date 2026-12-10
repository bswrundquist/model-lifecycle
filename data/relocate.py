# /// script
# requires-python = ">=3.11"
# dependencies = ["polars==1.27.1", "google-cloud-storage==3.1.0"]
# ///
"""Stage an immutable publication in another project without changing any write binding."""

import argparse
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Lock

from objects import GcsStore, Ref, document, sha

APP = Path(__file__).resolve().parents[1]


def publication_copy(source, dest):
    pairs: dict[str, dict] = {}
    lock = Lock()

    def remember(old: Ref, new_ref: Ref) -> Ref:
        with lock:
            pairs[old["uri"] + "#" + old["generation"]] = {
                "source": old,
                "destination": new_ref,
            }
        return new_ref

    def leaf(ref: Ref, name: str | None = None) -> dict:
        key = ref["uri"] + "#" + ref["generation"]
        with lock:
            known = pairs.get(key)
        if known:
            if known["source"]["sha256"] != ref["sha256"]:
                raise ValueError("Conflicting digest for " + key)
            return {**ref, **known["destination"]}
        content = source.get(ref)
        path = name or ref["uri"].removeprefix(source.root + "/")
        return {**ref, **remember(ref, dest.put(path, content))}

    def snapshot(ref: Ref) -> Ref:
        original = json.loads(source.get(ref))
        moved = dict(original)
        for key in ("parent", "source_snapshot"):
            if original.get(key):
                moved[key] = snapshot(original[key])
        moved["root"] = dest.root
        if "dataset_key" in moved:
            moved["dataset_key"] = moved["dataset_key"].replace(
                source.root + "/", dest.root + "/", 1
            )
        with ThreadPoolExecutor(12) as pool:
            moved["objects"] = list(pool.map(leaf, original["objects"]))
        # Original incoming delivery identity and batch evidence are retained.
        content = document(moved)
        return remember(
            ref, dest.put(f"datasets/{sha(content)}/manifest.json", content)
        )

    def split(entry, assignment, source_dataset, dataset):
        definition = {
            k: assignment[k]
            for k in (
                "algorithm_version",
                "strategy",
                "definition",
                "dataset",
                "patient_assignment",
            )
        }
        if (
            sha(document(definition)) != entry["id"]
            or assignment["id"] != entry["id"] or assignment["dataset"] != source_dataset
        ):
            raise ValueError("Original split identity or audit differs.")
        definition.update(
            dataset=dataset,
            definition=leaf(assignment["definition"]),
            patient_assignment=leaf(assignment["patient_assignment"])
            if definition["patient_assignment"]
            else None,
        )
        split_id = sha(document(definition))
        refs = [
            leaf(
                ref,
                ref["uri"]
                .removeprefix(source.root + "/")
                .replace(entry["id"], split_id),
            )
            for ref in assignment["objects"]
        ]
        content = document(
            {**assignment, **definition, "id": split_id, "objects": refs}
        )
        pin = remember(
            entry["manifest"],
            dest.put(f"assignments/{split_id}/manifest.json", content),
        )
        return split_id, pin

    return leaf, snapshot, split, remember, pairs


def relocate(*, stage: str, days: int) -> None:
    suffix = "" if days == 30 else f"-{days}d"
    registry = json.loads((APP / "infra/stage-bindings.json").read_bytes())["bindings"]
    legacy, new = registry["dev-shared"], registry[stage + "-standalone"]
    folder = APP / "public/datasets"
    receipt = json.loads((folder / f"patient-observations{suffix}.json").read_bytes())
    inputs = json.loads(
        (APP / f"data/registered/model-inputs{suffix}.json").read_bytes()
    )
    project = receipt["snapshot"]["project"]
    source = GcsStore.open(root=receipt["snapshot"]["root"], project=legacy["project"])
    dest = GcsStore.open(
        root=f"gs://{new['dataBucket']}/{project}", project=new["project"]
    )
    leaf, snapshot, copy_split, remember, pairs = publication_copy(source, dest)
    original = json.loads(source.get(receipt["registration"]))
    if original != {k: v for k, v in receipt.items() if k != "registration"}:
        raise ValueError("Bundled receipt differs from its published registration.")
    old_inputs = json.loads(source.get(inputs["manifest"]))
    if old_inputs != {k: v for k, v in inputs.items() if k != "manifest"}:
        raise ValueError("Training inputs differ from the published manifest.")
    dataset = snapshot(receipt["dataset"])
    moved = {
        **original,
        "dataset": dataset,
        "snapshot": json.loads(dest.get(dataset)),
        "definition": leaf(receipt["definition"]),
        "patient_assignment": leaf(receipt["patient_assignment"]),
        "assignments": [],
    }
    chosen = None
    for entry in original["assignments"]:
        assignment = json.loads(source.get(entry["manifest"]))
        if assignment["audit"] != entry["audit"]:
            raise ValueError("Original split audit differs.")
        split_id, pin = copy_split(entry, assignment, receipt["dataset"], dataset)
        moved["assignments"].append({**entry, "id": split_id, "manifest": pin})
        if entry["method"] == "patient_time":
            chosen = (entry["id"], split_id, pin)
    if chosen is None:
        raise ValueError("Training requires a patient-and-time assignment.")
    old_id, new_id, assignment_pin = chosen
    values = {
        **old_inputs,
        "dataset": dataset,
        "assignment": assignment_pin,
        "objects": [
            leaf(o, o["uri"].removeprefix(source.root + "/").replace(old_id, new_id))
            for o in inputs["objects"]
        ],
    }
    inp = remember(
        inputs["manifest"],
        dest.put(f"model_input_manifests/{new_id}.json", document(values)),
    )
    content = document(moved)
    registration = remember(
        receipt["registration"], dest.put(f"registrations/{sha(content)}.json", content)
    )
    result = {**moved, "registration": registration}
    dest.put(f"receipts/{registration['sha256']}.json", document(result))
    target = folder / stage
    target.mkdir(exist_ok=True)
    (target / f"patient-observations{suffix}.json").write_bytes(document(result))
    (target / f"model-inputs{suffix}.json").write_bytes(
        document({**values, "manifest": inp})
    )
    inventory = {
        "model": project,
        "stage": stage,
        "source": receipt["registration"],
        "destination": registration,
        "split": {"source": old_id, "destination": new_id},
        "counts": values["audit"]["counts"],
        "approval": "awaiting data owner",
        "objects": [pairs[k] for k in sorted(pairs)],
    }
    dest.put(f"relocations/{registration['sha256']}.json", document(inventory))
    print(stage, project, len(pairs), "verified pins", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", choices=["dev", "qa", "prod"])
    opts = parser.parse_args()
    for horizon in (60, 90, 30):
        relocate(stage=opts.stage, days=horizon)
