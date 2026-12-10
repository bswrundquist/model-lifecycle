# /// script
# requires-python = ">=3.11"
# dependencies = ["polars==1.27.1", "google-cloud-storage==3.1.0"]
# ///
"""Publish one immutable snapshot per completed Dev delivery."""

import argparse
import calendar
import json
import re
import sys
import time
from datetime import date, timedelta

import polars as pl
from cohort import HORIZON, read_parquet, validate
from google.api_core.exceptions import NotFound, PreconditionFailed
from manage import build_release, ingest, iso_day
from monthly_snapshots import DAY, DEFINITION, month_start
from objects import GcsStore, document, sha
from routing import resolve


def shift_months(day: date, count: int) -> date:
    start = month_start(day, count)
    return start.replace(
        day=min(day.day, calendar.monthrange(start.year, start.month)[1])
    )


def advance_delivery(store, parent, marker, folder):
    through = iso_day(marker["labels_through"])
    refs = marker.get("objects")
    if refs is None:
        refs = [
            {
                "uri": f"{store.root}/{folder}/observations.parquet",
                "generation": marker["generation"],
                "sha256": marker["sha256"],
            }
        ]
    if not isinstance(refs, list) or not refs:
        raise ValueError("Supply a nonempty list of pinned Parquet objects.")
    sources, frames, names = [], [], set()
    for item in refs:
        uri = item["uri"]
        if (
            not uri.startswith(f"{store.root}/{folder}/")
            or not uri.endswith(".parquet")
            or uri in names
            or not re.fullmatch(r"[1-9]\d*", str(item["generation"]))
            or not re.fullmatch(r"[a-f0-9]{64}", item["sha256"])
        ):
            raise ValueError(
                "Expected distinct, generation- and checksum-pinned Parquet files within the delivery folder."
            )
        names.add(uri)
        ref = {
            "uri": uri,
            "generation": str(item["generation"]),
            "sha256": item["sha256"],
        }
        sources.append(ref)
        frames.append(read_parquet(store.get(ref)))
    frame = pl.concat(frames)
    validate(frame, through)
    through = max(through, iso_day(parent["snapshot"]["labels_through"]))
    end = max(
        frame["prediction_date"].max(), iso_day(parent["snapshot"]["profile"]["end"])
    )
    start = shift_months(end + DAY, -DEFINITION["window_months"])
    frame = frame.filter(pl.col("prediction_date") >= start)
    if frame.is_empty():
        return parent
    correct = marker.get("correct", False)
    if not isinstance(correct, bool):
        raise TypeError("correct must be a boolean.")
    ref = ingest(
        store,
        frame,
        sources,
        through,
        parent["dataset"],
        correct,
        window=(start, end),
        definition={**DEFINITION, "dataset_key": store.root + "/model_data/"},
    )
    if ref == parent["dataset"]:
        return parent
    # Reserve the newest mature observation period for held-out scoring.
    held_end = min(end, through - timedelta(days=HORIZON))
    held_start = shift_months(held_end + DAY, -1)
    validation_start = shift_months(held_start, -2)
    gap = timedelta(days=HORIZON + 1)
    train_end = min(shift_months(start, 2) - DAY, validation_start - gap)
    policy = {
        **parent["policy"],
        "windows": {
            "training": [str(min(start, train_end)), str(train_end)],
            "validation": [
                str(validation_start),
                str(min(shift_months(validation_start, 1) - DAY, held_start - gap)),
            ],
            "held_out_evaluation": [str(held_start), str(held_end)],
        },
    }
    return build_release(store, ref, policy, allow_pending=True)


def read_json(blob):
    return json.loads(blob.download_as_bytes(if_generation_match=int(blob.generation)))


def sync(store, baseline, after):
    bucket = store.bucket
    root = store.prefix + "/"
    prefix = root + "delivery_log/"
    entries = sorted(
        bucket.list_blobs(prefix=prefix, match_glob="**/*.json"), key=lambda b: b.name
    )
    seen = {b.metadata["marker"] for b in entries}
    parent = read_json(entries[-1]) if entries else baseline

    def commit(receipt, identity):
        nonlocal parent
        blob = bucket.blob(prefix + f"{len(entries) + 1:012d}.json")
        blob.metadata = {"marker": identity}
        try:
            blob.upload_from_string(
                document(receipt),
                if_generation_match=0,
                content_type="application/json",
            )
        except PreconditionFailed:
            # Another worker committed this position. Retry against its head.
            return False
        entries.append(blob)
        seen.add(identity)
        parent = receipt
        return True

    # Existing month-based publications keep their original snapshot identities.
    legacy = sorted(
        bucket.list_blobs(prefix=root + "monthly_snapshots/"), key=lambda b: b.name
    )
    legacy_folders = set()
    for blob in legacy:
        if not re.fullmatch(r"\d{4}-\d{2}\.json", blob.name.split("/")[-1]):
            continue
        month = blob.name.split("/")[-1][:-5]
        legacy_folders.add(root + f"incoming/batch={month}/ready.json")
        identity = "legacy-" + month
        if identity not in seen and not commit(read_json(blob), identity):
            return page(entries, after)
    markers = sorted(
        bucket.list_blobs(prefix=root + "incoming/", match_glob="**/ready.json"),
        key=lambda b: (b.time_created, b.name),
    )
    errors = []
    for marker_blob in markers:
        identity = sha(f"{marker_blob.name}#{marker_blob.generation}".encode())
        if marker_blob.name in legacy_folders or identity in seen:
            continue
        folder = marker_blob.name[len(root) :].rsplit("/", 1)[0]
        try:
            receipt = advance_delivery(store, parent, read_json(marker_blob), folder)
        except (
            KeyError,
            ValueError,
            TypeError,
            NotFound,
            PreconditionFailed,
            pl.exceptions.PolarsError,
        ) as exc:
            # Already committed pages must remain available when a later delivery is invalid.
            errors.append(f"{folder}/ready.json: {exc}")
            continue
        if not commit(receipt, identity):
            break
    result = page(entries, after)
    if errors:
        result["error"] = " | ".join(errors[:3])
    return result


def page(entries, after):
    if after > len(entries):
        raise ValueError("Snapshot cursor exceeds the published delivery log.")
    batch = entries[after : after + 8]
    return {
        "receipts": [read_json(b) for b in batch],
        "next": after + len(batch),
        "more": after + len(batch) < len(entries),
    }


def mark_ready(store, delivery, files, through, correct):
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}", delivery):
        raise ValueError(
            "Supply a delivery ID containing letters, digits, dots, underscores or dashes."
        )
    if len(files) != len(set(files)):
        raise ValueError("A file was listed twice.")
    folder = f"incoming/batch={delivery}"
    refs = []
    for name in sorted(files):
        if not re.fullmatch(r"[A-Za-z0-9_.-]+\.parquet", name):
            raise ValueError("Supply Parquet filenames inside the delivery folder.")
        path = f"{folder}/{name}"
        blob = store.bucket.get_blob(f"{store.prefix}/{path}")
        if blob is None:
            raise ValueError(f"Upload {path} before marking the delivery ready.")
        data = blob.download_as_bytes(if_generation_match=int(blob.generation))
        refs.append(
            {
                "uri": f"{store.root}/{path}",
                "generation": str(blob.generation),
                "sha256": sha(data),
            }
        )
    return store.put(
        f"{folder}/ready.json",
        document(
            {
                "objects": refs,
                "labels_through": str(through),
                "correct": correct,
            }
        ),
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binding")
    parser.add_argument("--after", type=int, default=0)
    parser.add_argument(
        "--watch", action="store_true", help="Poll independently of the browser."
    )
    commands = parser.add_subparsers(dest="command")
    ready = commands.add_parser(
        "mark-ready", help="Finalize a completed upstream delivery."
    )
    ready.add_argument("--delivery", required=True)
    ready.add_argument("--files", nargs="+", default=["observations.parquet"])
    ready.add_argument("--labels-through", required=True, type=iso_day)
    ready.add_argument("--correct", action="store_true")
    args = parser.parse_args()
    if args.after < 0:
        parser.error("--after must be nonnegative.")
    binding = resolve(stage="dev", revision=args.binding)
    model = "hospitalization-30d"
    store = GcsStore.open(
        root=f"gs://{binding['dataBucket']}/{model}", project=binding["project"]
    )
    registration = binding["horizons"][model]["receipt"]
    baseline = {**json.loads(store.get(registration)), "registration": registration}
    if args.command == "mark-ready":
        marker = mark_ready(
            store, args.delivery, args.files, args.labels_through, args.correct
        )
        print(marker["uri"])
        sys.exit(0)
    cursor = args.after
    while True:
        try:
            result = sync(store, baseline, cursor)
            if not args.watch:
                print(json.dumps(result))
                break
            cursor = result["next"]
            if result.get("error"):
                print(result["error"], file=sys.stderr, flush=True)
            if result["more"]:
                continue
        except Exception as exc:
            if not args.watch:
                raise
            print(str(exc), file=sys.stderr, flush=True)
        time.sleep(60)
