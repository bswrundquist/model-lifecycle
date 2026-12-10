# /// script
# requires-python = ">=3.11"
# dependencies = ["polars==1.27.1", "google-cloud-storage==3.1.0"]
# ///
"""Create a date slice of a pinned Dev snapshot or publish its patient groups."""

import argparse
import json
from datetime import date
from pathlib import Path

import polars as pl
from cohort import KEY, profile, validate
from manage import build_release, iso_day, read_days, save_registration
from objects import GcsStore, document, sha
from registration import pin
from routing import resolve


def create_snapshot(store, base, name, start, end):
    source = base["snapshot"]
    name = name.strip()
    if not 1 <= len(name) <= 100 or not name.isprintable():
        raise ValueError("Enter a dataset name of up to 100 printable characters.")
    if not source["profile"]["start"] <= start <= end <= source["profile"]["end"]:
        raise ValueError("Choose a date range within the source snapshot.")
    iso_day(start)
    iso_day(end)
    files = [f for f in source["objects"] if start <= f["event_date"] <= end]
    if not files:
        raise ValueError("No prediction dates fall within this range.")
    frame = pl.concat(list(read_days(store, files).values())).sort(KEY)
    horizon = source["prediction_horizon_days"]
    validate(frame, date.fromisoformat(source["labels_through"]), horizon=horizon)
    snapshot = {
        **source,
        "dataset_key": store.root + "/cohorts/" + sha(name.encode()),
        "dataset_name": name,
        "dataset_definition_version": 1,
        "source_snapshot": base["dataset"],
        "parent": None,
        "objects": files,
        "batch": [],
        "profile": profile(frame, horizon=horizon),
    }
    raw = document(snapshot)
    ref = store.put(f"datasets/{sha(raw)}/manifest.json", raw)
    return save_registration(
        store,
        {
            "format": base["format"],
            "dataset": ref,
            "snapshot": snapshot,
            "definition": base["definition"],
            "policy": base["policy"],
            "assignments": [],
            "assignment_pending": "Define the patient split for this snapshot.",
        },
    )


def publish_holdout(store, base, snapshot_ref, validation, held):
    if min(validation, held) <= 0 or validation + held >= 10000:
        raise ValueError("Leave a positive patient share for all three groups.")
    derived = pin(ref=snapshot_ref) != pin(ref=base["dataset"])
    if derived:
        snapshot = json.loads(store.get(snapshot_ref))
        allowed = {f["uri"]: f for f in base["snapshot"]["objects"]}
        files = snapshot["objects"]
        if (
            snapshot.get("source_snapshot") != base["dataset"]
            or snapshot["project"] != base["snapshot"]["project"]
            or not files
            or len(files) > len(allowed)
            or len({f["uri"] for f in files}) != len(files)
            or any(allowed.get(f["uri"]) != f for f in files)
        ):
            raise ValueError(
                "Select a dataset created from the configured Dev snapshot."
            )
    else:
        snapshot_ref = base["dataset"]
    policy = {
        **base["policy"],
        "training_basis_points": 10000 - validation - held,
        "validation_basis_points": validation,
    }
    return build_release(store, snapshot_ref, policy, patient_only=derived)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("project")
    cli.add_argument("binding")
    sub = cli.add_subparsers(dest="action", required=True)
    create = sub.add_parser("create")
    for key in ("name", "start", "end"):
        create.add_argument(key)
    split = sub.add_parser("split")
    split.add_argument("snapshot_ref")
    split.add_argument("validation", type=int)
    split.add_argument("held", type=int)
    args = cli.parse_args()
    binding = resolve(stage="dev", revision=args.binding)
    configured = binding["horizons"][args.project]
    app = Path(__file__).resolve().parents[1]
    base = json.loads((app / "public" / configured["url"].lstrip("/")).read_bytes())
    root = f"gs://{binding['dataBucket']}/{args.project}"
    if (
        pin(ref=base["registration"]) != pin(ref=configured["receipt"])
        or pin(ref=base["dataset"]) != pin(ref=configured["dataset"])
        or base["snapshot"]["root"] != root
        or base["snapshot"]["project"] != args.project
        or sha(document(base["snapshot"])) != base["dataset"]["sha256"]
    ):
        raise ValueError("Source snapshot differs from the active Dev binding.")
    store = GcsStore.open(root=root, project=binding["project"])
    if args.action == "create":
        result = create_snapshot(store, base, args.name, args.start, args.end)
    else:
        result = publish_holdout(
            store, base, json.loads(args.snapshot_ref), args.validation, args.held
        )
    print(json.dumps(result))


if __name__ == "__main__":
    main()
