"""Materialize and pin the producer's archive before examining any fitted object."""

from __future__ import annotations

import json
import mimetypes
import re
from pathlib import Path, PurePosixPath

from healthpipe.verification import verify_run
from pins import ContractError, cloud, read, require, sha

KINDS = {
    "model_card.html": "card",
    "executed.ipynb": "notebook",
    "metrics.json": "metrics",
    "source.json": "data",
    "splits.parquet": "split",
    "trials.json": "trials",
    "selected.json": "selection",
    "state.json": "state",
    "inventory.json": "inventory",
    "uncertainty.json": "uncertainty",
    "predictions.parquet": "predictions",
    "config.resolved.json": "configuration",
    "feature_schema.json": "schema",
    "bundle/manifest.json": "manifest",
    "bundle/estimator.joblib": "estimator",
    "bundle/smoke-input.parquet": "fixture-input",
    "bundle/smoke-expected.parquet": "fixture-output",
}
BUNDLE = {
    "bundle/" + name
    for name in (
        "manifest.json",
        "predictor.py",
        "estimator.joblib",
        "requirements.txt",
        "smoke-input.parquet",
        "smoke-expected.parquet",
        "verification.json",
    )
}
REQUIRED = (
    set(KINDS)
    | BUNDLE
    | {
        "source.ipynb",
        "config.source.json",
        "config.original.yaml",
        "notebook.status.json",
        "events.jsonl",
        "optuna_study.json",
        "environment.json",
        "calibration.json",
    }
)
MAX_OBJECT = 512 << 20
MAX_ARCHIVE = 8 << 30


def artifact(path: str, uri: str, data: bytes, pin: str) -> dict:
    kind = KINDS.get(path, "bundle" if path.startswith("bundle/") else "payload")
    content = {
        ".html": "text/html",
        ".json": "application/json",
        ".ipynb": "application/x-ipynb+json",
        ".parquet": "application/vnd.apache.parquet",
        ".joblib": "application/octet-stream",
    }.get(Path(path).suffix, mimetypes.guess_type(path)[0] or "application/octet-stream")
    return {
        "path": path,
        "kind": kind,
        "uri": uri,
        "generation": pin,
        "sha256": sha(data),
        "size": len(data),
        "contentType": content,
    }


def safe_name(path: str) -> None:
    p = PurePosixPath(path)
    require(
        p.as_posix() == path
        and not p.is_absolute()
        and ".." not in p.parts
        and "." not in p.parts
        and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/ -]{0,255}", path),
        "Unsafe archive inventory path.",
    )


def materialize(root: Path, folder: Path, archive: str, run: str) -> tuple[dict, dict]:
    entries = {}

    def fetch(name, expected=None, size=8 << 20):
        safe_name(name)
        require(name not in entries and name != "claim.json", "Duplicate or internal archive entry.")
        uri = archive + "/" + name
        metadata = {}
        try:
            data, pin = read(root, uri, expected, limit=size, metadata=metadata)
        except (FileNotFoundError, ContractError) as exc:
            raise ContractError(f"Cannot verify {name}. Restore the pinned payload and reconcile.") from exc
        require(expected is None or len(data) == size, "Archive payload size differs from the inventory.")
        path = folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        entries[name] = {**artifact(name, uri, data, pin), **metadata}
        return data

    state = json.loads(fetch("state.json"))
    require(
        state.get("state") == "succeeded" and state.get("run_id") == run and state.get("uri") == archive,
        "The canonical training archive is incomplete or belongs to another run. Check trainer status.",
    )
    inventory = json.loads(fetch("inventory.json"))
    require(
        isinstance(inventory.get("files"), list) and 1 <= len(inventory["files"]) <= 500,
        "Missing or unbounded archive inventory.",
    )
    total = 0
    for item in inventory["files"]:
        size = item["bytes"]
        require(
            type(size) is int and 0 <= size <= MAX_OBJECT and re.fullmatch(r"[0-9a-f]{64}", item["sha256"]),
            "Invalid inventory digest or payload exceeds the worker byte limit.",
        )
        total += size
        require(total <= MAX_ARCHIVE, "Archive exceeds the authorized verification limit.")
        fetch(item["path"], item["sha256"], size)
    require(
        not (REQUIRED - entries.keys()),
        "Archive missing required model, evaluation, notebook or runtime evidence.",
    )
    # Use the producer's verifier against the immutable copies. It never resolves a mutable GCS prefix.
    verification = verify_run(str(folder))
    require(verification["run_id"] == run, "Archive verification returned another run.")
    return state, entries


def restore(root: Path, folder: Path, receipt: dict, names: set[str]) -> dict:
    """Use only pins recorded at ingestion; never fall back to the current generation."""
    entries = {entry["path"]: entry for entry in receipt["artifacts"]}
    require(
        len(entries) == len(receipt["artifacts"]) and names <= entries.keys(),
        "Receipt is missing unique runtime artifact pins. Reconcile the original ingestion.",
    )
    for name in sorted(names):
        safe_name(name)
        pin = entries[name]
        uri = receipt["archiveUri"] + "/" + name
        require(
            pin["uri"] == uri and 0 <= pin["size"] <= MAX_OBJECT and pin.get("generation"),
            "Artifact differs from the authorized archive location or lacks a generation.",
        )
        if cloud(uri):
            require(re.fullmatch(r"[1-9][0-9]*", pin["generation"]), "Invalid historical GCS generation.")
            uri += "#" + pin["generation"]
        payload, actual = read(root, uri, pin["sha256"], limit=pin["size"])
        require(
            pin["generation"] == actual and len(payload) == pin["size"],
            "Object generation or byte count does not match historical evidence.",
        )
        path = folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(payload)
    return entries
