# /// script
# requires-python = ">=3.11"
# dependencies = ["polars==1.27.1", "google-cloud-storage==3.1.0"]
# ///
"""Build, register, split, and read immutable patient-date Parquet snapshots."""

import argparse
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path
from typing import Any

import polars as pl
from cohort import (
    FEATURES,
    HORIZON,
    KEY,
    ROLES,
    SCHEMA,
    STRATEGIES,
    assign,
    audit,
    merge_day,
    parquet,
    patient_map,
    profile,
    read_parquet,
    schema_for,
    synthetic,
    target_column,
    validate,
    windows,
)
from google.cloud import storage
from objects import GcsStore, Ref, document, sha
from routing import resolve

HERE = Path(__file__).resolve().parent
WORKERS = 8


def iso_day(value: str) -> date:
    try:
        day = date.fromisoformat(value)
        if day.isoformat() == value:
            return day
    except (TypeError, ValueError):
        pass
    raise ValueError(f"Use a calendar date in YYYY-MM-DD format: {value!r}.")


def literal_gcs(value: str) -> str:
    if not isinstance(value, str) or not value.startswith("gs://"):
        raise ValueError("Supply a literal gs:// path.")
    bucket, _, key = value[5:].partition("/")
    if (
        not bucket
        or any(c.isspace() or c in "*?[]{}" for c in value)
        or any(part in {".", ".."} for part in key.split("/"))
    ):
        raise ValueError(f"Supply a literal GCS path without wildcards: {value!r}.")
    return value


def partition_date(path: str) -> date | None:
    values = [
        part.removeprefix("event_date=")
        for part in path[5:].split("/")[1:]
        if part.startswith("event_date=")
    ]
    if len(values) > 1:
        raise ValueError(f"Multiple event_date partitions in {path}.")
    return iso_day(values[0]) if values else None


def resolve_input_list(selection: dict) -> list[str]:
    if not isinstance(selection, dict):
        raise TypeError("Use an object with base_uri and dates, or with paths.")
    if set(selection) == {"base_uri", "dates"}:
        base = literal_gcs(selection["base_uri"]).rstrip("/")
        if "#" in base or partition_date(base) or base.endswith(".parquet"):
            raise ValueError(
                "Use the GCS folder above the event_date partitions as base_uri."
            )
        values = selection["dates"]
        if not isinstance(values, list) or not values:
            raise ValueError("Supply at least one date.")
        return sorted({f"{base}/event_date={iso_day(value)}/" for value in values})
    if (
        set(selection) != {"paths"}
        or not isinstance(selection["paths"], list)
        or not selection["paths"]
    ):
        raise ValueError("Supply base_uri and dates, or a nonempty list of paths.")
    paths = set()
    for value in selection["paths"]:
        path = literal_gcs(value)
        key = path[5:].partition("/")[2]
        name, sep, generation = key.partition("#")
        if (
            not key
            or not (key.endswith("/") or name.endswith(".parquet"))
            or (
                sep
                and not (
                    name.endswith(".parquet")
                    and generation.isascii()
                    and generation.isdecimal()
                )
            )
        ):
            raise ValueError(f"Use a Parquet object or a folder ending in /: {path}.")
        partition_date(path)
        paths.add(path)
    return sorted(paths)


def load_input_list(
    selection: dict, client: storage.Client
) -> tuple[pl.DataFrame, list[dict]]:
    frames, refs = [], []
    seen: set[str] = set()
    for path in resolve_input_list(selection):
        frame, objects = load_batch(path, client)
        expected = partition_date(path)
        if expected and (
            "prediction_date" not in frame.columns
            or frame["prediction_date"].unique().to_list() != [expected]
        ):
            raise ValueError(f"Expected only prediction_date {expected} under {path}.")
        for ref in objects:
            if ref["uri"] in seen:
                raise ValueError(
                    f"Overlapping inputs resolve to the same object: {ref['uri']}."
                )
            seen.add(ref["uri"])
            refs.append(ref)
        frames.append(frame)
    return pl.concat(frames), refs


def load_batch(source: str, client: storage.Client) -> tuple[pl.DataFrame, list[dict]]:
    if source.startswith("gs://"):
        bucket_name, _, key = source[5:].partition("/")
        bucket = client.bucket(bucket_name)
        if not key:
            raise ValueError("Specify an incoming Parquet file or batch directory.")
        if key.endswith("/"):
            blobs = sorted(
                (
                    b
                    for b in bucket.list_blobs(prefix=key)
                    if b.name.endswith(".parquet")
                ),
                key=lambda b: b.name,
            )
        else:
            name, sep, gen = key.partition("#")
            blob = bucket.blob(name, generation=int(gen) if sep else None)
            blob.reload()
            blobs = [blob]

        def fetch(blob: storage.Blob) -> tuple[pl.DataFrame, dict]:
            data = blob.download_as_bytes(
                if_generation_match=int(blob.generation), timeout=45
            )
            return read_parquet(data), {
                "uri": f"gs://{bucket_name}/{blob.name}",
                "generation": str(blob.generation),
                "sha256": sha(data),
            }

        with ThreadPoolExecutor(WORKERS) as pool:
            batches = list(pool.map(fetch, blobs))
    else:
        local = Path(source)
        files = sorted(local.rglob("*.parquet")) if local.is_dir() else [local]
        batches = []
        for path in files:
            data = path.read_bytes()
            batches.append(
                (read_parquet(data), {"file": path.name, "sha256": sha(data)})
            )
    if not batches:
        raise ValueError(
            f"No Parquet files in {source}. Check the requested partition."
        )
    return pl.concat(
        [
            frame.select(*SCHEMA) if set(frame.columns) == set(SCHEMA) else frame
            for frame, _ in batches
        ]
    ), [ref for _, ref in batches]


def get_day(store: GcsStore, file: dict) -> pl.DataFrame:
    frame = read_parquet(store.get(file))
    if frame.height != file["rows"] or frame["prediction_date"].unique().to_list() != [
        date.fromisoformat(file["event_date"])
    ]:
        raise ValueError("Pinned file metadata disagrees with the partition contents.")
    return frame


def read_days(store: GcsStore, files: list[dict]) -> dict[str, pl.DataFrame]:
    with ThreadPoolExecutor(WORKERS) as pool:
        return dict(
            zip(
                (f["event_date"] for f in files),
                pool.map(lambda f: get_day(store, f), files),
                strict=True,
            )
        )


def ingest(
    store: GcsStore,
    frame: pl.DataFrame,
    inputs: list[dict],
    through: date,
    parent: Ref | None,
    correct: bool,
    *,
    horizon: int = HORIZON,
    window: tuple[date, date] | None = None,
    definition: dict | None = None,
) -> Ref:
    validate(frame, through, horizon=horizon)
    previous = json.loads(store.get(parent)) if parent else None
    if previous and previous["prediction_horizon_days"] != horizon:
        raise ValueError("Parent snapshot has a different prediction horizon.")
    if previous and through < date.fromisoformat(previous["labels_through"]):
        raise ValueError(
            "The outcome observation watermark cannot move backwards from the parent."
        )
    previous_files = previous["objects"] if previous else []
    removed = False
    if window:
        first, last = map(str, window)
        if (
            frame["prediction_date"].min() < window[0]
            or frame["prediction_date"].max() > window[1]
        ):
            raise ValueError(
                "Incoming rows fall outside the requested snapshot window."
            )
        retained = [f for f in previous_files if first <= f["event_date"] <= last]
        removed = len(retained) != len(previous_files)
        previous_files = retained
    by_day = read_days(store, previous_files)
    files = {file["event_date"]: file for file in previous_files}
    changes = []
    for (day,), group in frame.partition_by("prediction_date", as_dict=True).items():
        key = day.isoformat()
        new = (
            merge_day(by_day[key], group, correct, horizon=horizon)
            if key in by_day
            else group.sort(KEY)
        )
        if key not in by_day or not new.equals(by_day[key]):
            by_day[key] = new
            changes.append(key)
    if (
        parent
        and not removed
        and not changes
        and str(through) == previous["labels_through"]
        and (
            not definition
            or previous.get("dataset_definition_version", 1)
            == definition["definition_version"]
        )
    ):
        return parent

    complete = pl.concat(list(by_day.values()))
    validate(complete, through, horizon=horizon)
    stats = profile(complete, horizon=horizon)

    def upload_day(day: str) -> dict:
        data = parquet(by_day[day])
        obj = store.put(f"model_data/event_date={day}/part-{sha(data)}.parquet", data)
        return {**obj, "event_date": day, "rows": by_day[day].height}

    with ThreadPoolExecutor(WORKERS) as pool:
        files.update(zip(changes, pool.map(upload_day, changes), strict=True))
    manifest = {
        "format": "model-lifecycle-dataset/v1",
        "project": f"hospitalization-{horizon}d",
        "root": store.root,
        "parent": parent,
        "batch": inputs,
        "labels_through": str(through),
        "grain": KEY,
        "target": target_column(horizon),
        "target_definition": f"Any synthetic hospital admission on days 1 through {horizon} after prediction_date.",
        "prediction_horizon_days": horizon,
        "features": FEATURES,
        "schema": {name: str(dtype) for name, dtype in schema_for(horizon).items()},
        "profile": stats,
        "objects": [files[day] for day in sorted(files)],
    }
    if previous:
        for field in ("dataset_key", "dataset_definition_version"):
            if field in previous:
                manifest[field] = previous[field]
    if definition:
        manifest["dataset_key"] = definition["dataset_key"]
        manifest["dataset_definition_version"] = definition["definition_version"]
    data = document(manifest)
    return store.put(f"datasets/{sha(data)}/manifest.json", data)


def build_release(
    store: GcsStore, dataset_ref: Ref, policy: dict, *, allow_pending=False, patient_only=False
) -> dict:
    ds = json.loads(store.get(dataset_ref))
    if ds["format"] != "model-lifecycle-dataset/v1":
        raise ValueError("Use a dataset manifest receipt.")
    horizon = ds["prediction_horizon_days"]
    if policy.get("prediction_horizon_days", HORIZON) != horizon:
        raise ValueError("Split and dataset prediction horizons differ.")
    windows(policy)
    frame = pl.concat(list(read_days(store, ds["objects"]).values())).sort(KEY)
    validate(frame, date.fromisoformat(ds["labels_through"]), horizon=horizon)
    if profile(frame, horizon=horizon) != ds["profile"]:
        raise ValueError("Source profile failed reconciliation after the GCS read.")
    mapping = patient_map(frame, policy)
    policy_data = document(policy)
    policy_ref = store.put(f"definitions/{sha(policy_data)}.json", policy_data)
    data = parquet(mapping)
    patient_ref = store.put(f"patient_assignments/{sha(data)}.parquet", data)
    if not read_parquet(store.get(patient_ref)).equals(mapping):
        raise ValueError("Patient assignment manifest failed read-back.")
    assignments = []
    pending = None
    for strategy in (["patient"] if patient_only else STRATEGIES):
        expected = assign(frame, mapping, policy, strategy)
        if allow_pending and not set(ROLES).issubset(
            expected["split"].unique().to_list()
        ):
            pending = "More labeled observations are needed across the training, validation, and held-out windows."
            assignments = []
            break
        definition = {
            "algorithm_version": 1,
            "strategy": strategy,
            "definition": policy_ref,
            "dataset": dataset_ref,
            "patient_assignment": patient_ref if strategy != "time" else None,
        }
        assignment_id = sha(document(definition))
        stats = audit(frame, expected, policy, strategy)
        files = []
        actual = []
        for (role,), group in expected.partition_by("split", as_dict=True).items():
            members = parquet(group.drop("split"))
            ref = store.put(
                f"split_data/assignment_version={assignment_id}/split={role}/members.parquet",
                members,
            )
            files.append({**ref, "split": role, "rows": group.height})
            actual.append(read_parquet(store.get(ref)).with_columns(split=pl.lit(role)))
        observed = pl.concat(actual).select(expected.columns).sort(KEY)
        if (
            not observed.equals(expected)
            or audit(frame, observed, policy, strategy) != stats
        ):
            raise ValueError("Stored partition membership failed reconciliation.")
        assignment = {
            **definition,
            "id": assignment_id,
            "audit": stats,
            "objects": files,
        }
        ref = store.put(
            f"assignments/{assignment_id}/manifest.json", document(assignment)
        )
        assignments.append(
            {"method": strategy, "id": assignment_id, "manifest": ref, "audit": stats}
        )
    catalog = {
        "format": "model-lifecycle-gcs/v1",
        "dataset": dataset_ref,
        "snapshot": ds,
        "policy": policy,
        "definition": policy_ref,
        "patient_assignment": patient_ref,
        "assignments": assignments,
    }
    if pending:
        catalog["assignment_pending"] = pending
    return save_registration(store, catalog)


def save_registration(store: GcsStore, catalog: dict) -> dict:
    raw = document(catalog)
    ref = store.put(f"registrations/{sha(raw)}.json", raw)
    receipt = {**catalog, "registration": ref}
    store.put(f"receipts/{ref['sha256']}.json", document(receipt))
    return receipt


def materialize(
    store: GcsStore, receipt: dict, strategy: str, role: str
) -> pl.DataFrame:
    release = json.loads(store.get(receipt["registration"]))
    ds = json.loads(store.get(release["dataset"]))
    entry = next(a for a in release["assignments"] if a["method"] == strategy)
    assignment = json.loads(store.get(entry["manifest"]))
    if (
        assignment["dataset"] != release["dataset"]
        or assignment["strategy"] != strategy
    ):
        raise ValueError("Assignment and selected snapshot differ.")
    member_file = next(f for f in assignment["objects"] if f["split"] == role)
    members = read_parquet(store.get(member_file))
    needed = set(map(str, members["prediction_date"].unique()))
    dates = [f for f in ds["objects"] if f["event_date"] in needed]
    source = pl.concat(list(read_days(store, dates).values()))
    result = (
        members.select(KEY).join(source, on=KEY, how="inner", validate="1:1").sort(KEY)
    )
    if result.height != member_file["rows"] or result[ds["target"]].null_count():
        raise ValueError(
            "Training input failed pinned membership or label reconciliation."
        )
    return result


def publish_inputs(store: GcsStore, receipt: dict, strategy: str) -> dict:
    release = json.loads(store.get(receipt["registration"]))
    entry = next(a for a in release["assignments"] if a["method"] == strategy)
    inputs = []
    served = []
    membership = []
    for role in ROLES:
        rows = materialize(store, receipt, strategy, role)
        monthly = rows.with_columns(
            event_month=pl.col("prediction_date").dt.month_start()
        )
        for (month,), part in monthly.partition_by("event_month", as_dict=True).items():
            name = f"model_inputs/assignment_version={entry['id']}/split={role}/event_month={month}/part-00000.parquet"
            records = part.drop("event_month")
            ref = store.put(name, parquet(records))
            actual = read_parquet(store.get(ref))
            if not actual.equals(records):
                raise ValueError(
                    "Served observations differ from their pinned source and assignment."
                )
            served.append(actual)
            membership.append(
                actual.select(KEY).with_columns(split=pl.lit(role), reason=pl.lit(""))
            )
            inputs.append(
                {**ref, "split": role, "event_month": str(month), "rows": actual.height}
            )
    checked = audit(
        pl.concat(served), pl.concat(membership), release["policy"], strategy
    )
    if checked["counts"] != entry["audit"]["counts"]:
        raise ValueError(
            "Published feature files disagreed with the registered split counts."
        )
    manifest = {
        "format": "model-lifecycle-model-inputs/v1",
        "dataset": release["dataset"],
        "assignment": entry["manifest"],
        "strategy": strategy,
        "features": FEATURES,
        "target": release["snapshot"]["target"],
        "objects": inputs,
        "audit": checked,
    }
    ref = store.put(f"model_input_manifests/{entry['id']}.json", document(manifest))
    return {**manifest, "manifest": ref}


def save_output(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(document(data))


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--root", help="Dedicated GCS dataset root")
    cli.add_argument("--project")
    cli.add_argument("--horizon", type=int, default=HORIZON, help="Days to predict admission for synthetic generation and ingestion (default 30)")
    cli.add_argument("--stage", choices=("dev", "qa", "prod"), default="dev")
    sub = cli.add_subparsers(dest="command", required=True)
    gen = sub.add_parser("generate", help="Make a deterministic synthetic delivery")
    gen.add_argument("--start", required=True, type=date.fromisoformat)
    gen.add_argument("--end", required=True, type=date.fromisoformat)
    gen.add_argument("--patients", type=int, required=True)
    gen.add_argument("--labels-through", required=True, type=date.fromisoformat)
    gen.add_argument(
        "--out",
        required=True,
        help="Local Parquet file or immutable gs:// path under --root/incoming/",
    )
    reg = sub.add_parser("ingest", help="Validate and register a new source snapshot")
    source = reg.add_mutually_exclusive_group(required=True)
    source.add_argument(
        "--input",
        help="A local or GCS Parquet file or batch directory. Use / for a GCS directory.",
    )
    source.add_argument(
        "--input-list",
        type=Path,
        help="JSON file with base_uri and dates, or literal GCS paths.",
    )
    reg.add_argument(
        "--dates",
        nargs="+",
        metavar="YYYY-MM-DD",
        help="Read only these event_date partitions under --input.",
    )
    reg.add_argument("--parent", type=Path, help="Previous dataset receipt JSON")
    reg.add_argument("--labels-through", required=True, type=date.fromisoformat)
    reg.add_argument(
        "--correct",
        action="store_true",
        help="Permit explicit revisions to previously populated fields",
    )
    reg.add_argument("--out", type=Path, required=True)
    split = sub.add_parser(
        "split", help="Publish reusable assignments and a registration receipt"
    )
    split.add_argument("--dataset", required=True, type=Path)
    split.add_argument("--policy", type=Path, default=HERE / "holdout-v1.json")
    split.add_argument("--out", type=Path, required=True)
    read = sub.add_parser(
        "read-split", help="Materialize one split using only pinned objects"
    )
    read.add_argument("--release", required=True, type=Path)
    read.add_argument("--strategy", required=True, choices=STRATEGIES)
    read.add_argument("--split", required=True, choices=ROLES)
    read.add_argument("--out", type=Path, required=True)
    publish = sub.add_parser(
        "publish-inputs", help="Write physically separated, model-ready Parquet to GCS"
    )
    publish.add_argument("--release", required=True, type=Path)
    publish.add_argument("--strategy", required=True, choices=STRATEGIES)
    publish.add_argument(
        "--out",
        required=True,
        type=Path,
        help="Local copy of the pinned input manifest and its reference",
    )
    args = cli.parse_args()
    binding = resolve(stage=args.stage)
    args.project = args.project or binding["project"]
    if args.horizon < 1:
        cli.error("--horizon requires a positive whole number of days.")
    args.root = args.root or f"gs://{binding['dataBucket']}/hospitalization-{args.horizon}d"
    if args.command == "generate":
        frame = synthetic(args.start, args.end, args.patients, args.labels_through, horizon=args.horizon)
        validate(frame, args.labels_through, horizon=args.horizon)
        if args.out.startswith("gs://"):
            store = GcsStore.open(args.root, args.project)
            if not args.out.startswith(store.root + "/incoming/"):
                raise ValueError("Stage deliveries under this root's incoming/ prefix.")
            ref = store.put(args.out[len(store.root) + 1 :], parquet(frame))
            print(json.dumps(ref))
        else:
            Path(args.out).write_bytes(parquet(frame))
        return

    selection = None
    if args.command == "ingest":
        if args.dates and args.input_list:
            cli.error(
                "--dates takes the base URI from --input. An --input-list already specifies its selection."
            )
        if args.input_list:
            selection = json.loads(args.input_list.read_text())
        elif args.dates:
            selection = {"base_uri": args.input, "dates": args.dates}
        if args.input_list or args.dates:
            resolve_input_list(selection)
    store = GcsStore.open(args.root, args.project)
    if args.command == "ingest":
        if selection is None:
            batch, inputs = load_batch(args.input, store.bucket.client)
        else:
            batch, inputs = load_input_list(selection, store.bucket.client)
        parent = json.loads(args.parent.read_text()) if args.parent else None
        receipt = ingest(
            store, batch, inputs, args.labels_through, parent, args.correct, horizon=args.horizon
        )
        save_output(args.out, receipt)
        print(receipt["uri"], "generation", receipt["generation"])
    elif args.command == "split":
        release = build_release(
            store,
            json.loads(args.dataset.read_text()),
            json.loads(args.policy.read_text()),
        )
        save_output(args.out, release)
        print(release["registration"]["uri"])
        print(json.dumps(release["snapshot"]["profile"], indent=2))
    elif args.command == "publish-inputs":
        output = publish_inputs(
            store, json.loads(args.release.read_text()), args.strategy
        )
        save_output(args.out, output)
        print(output["manifest"]["uri"])
    else:
        frame = materialize(
            store, json.loads(args.release.read_text()), args.strategy, args.split
        )
        frame.write_parquet(args.out, compression="zstd")
        print(frame.height, "observations written to", args.out)


if __name__ == "__main__":
    main()
