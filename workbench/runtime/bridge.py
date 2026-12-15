"""Explicit publisher-side conversion for a group-disjoint three-role approval.

The only labels used during conversion are role names. No outcome, holdout record
or training record participates in the choice of a new development subdivision.
"""

from __future__ import annotations

import io
from pathlib import Path

import pandas as pd
from datasets import Publication, configure, publication, scoped_input, validate_sources
from healthpipe.splits import make_splits
from pins import ContractError, cloud, digest, encode, publish, read, require, sha

VERSION = "legacy-disjoint-validation/v1"


def derive(item: Publication, assigned: pd.DataFrame, frame: pd.DataFrame) -> pd.DataFrame:
    cfg = item.config
    require(
        item.roles == "legacy-three" and item.bridge is None and cfg.split.strategy == "group",
        "The bridge supports only group-disjoint source cohorts. Request native time assignments.",
    )
    keys = [cfg.patient_id] + ([cfg.row_id] if cfg.row_id else [])
    fields = {*keys, "row_position", "source_fingerprint", "split", "exclusion_reason"}
    require(
        set(assigned) == fields
        and assigned[keys].equals(frame[keys])
        and assigned.row_position.tolist() == list(range(len(frame)))
        and assigned.source_fingerprint.eq(item.fingerprint).all(),
        "Legacy assignment rows, keys or source fingerprint differ from the prepared table.",
    )
    require(
        set(assigned.split.unique()) == {"training", "validation", "held_out_evaluation"}
        and assigned.exclusion_reason.eq("").all(),
        "Supply three complete, explicit legacy roles.",
    )
    patients = cfg.patient_id
    require(
        assigned.groupby(patients).split.nunique().max() == 1,
        "Legacy patient crosses roles. A bridge cannot repair leakage.",
    )
    reserve = assigned.split == "validation"
    ids = assigned.loc[reserve, patients].drop_duplicates().tolist()
    ids.sort(key=lambda value: digest([VERSION, value]))
    mapping = {key: ("tune", "calibration", "threshold")[i % 3] for i, key in enumerate(ids)}
    out = assigned.copy()
    out["split"] = assigned.split.map({"training": "train", "held_out_evaluation": "test"})
    out.loc[reserve, "split"] = assigned.loc[reserve, patients].map(mapping)
    require(
        out.split.eq("test").equals(assigned.split.eq("held_out_evaluation"))
        and out.split.eq("train").equals(assigned.split.eq("training")),
        "Bridge changed training or final evaluation membership.",
    )
    return out


def provenance(original: Publication, request: dict) -> dict:
    return {
        "version": VERSION,
        "source": request["inputManifest"],
        "sourceSha256": request["manifestSha256"],
        "assignmentSha256": original.assignmentSha256,
        "training": "train",
        "validation": "tune, calibration, threshold by deterministic patient round-robin",
        "held_out_evaluation": "test",
    }


def verify_bridge(root: Path, request: dict, item: Publication, frame, actual) -> None:
    """Never accept a relabelled lock on the strength of a bridge label."""
    ref = item.bridge
    scoped_input(root, request, ref["source"])
    old = {**request, "inputManifest": ref["source"], "manifestSha256": ref["sourceSha256"]}
    original = publication(root, old, legacy=True)
    require(ref == provenance(original, old), "Unexpected bridge source identity or mapping.")
    expected = original.model_copy(deep=True)
    expected.roles = item.roles
    expected.bridge = item.bridge
    expected.assignmentSha256 = item.assignmentSha256
    expected.config.split.assignment_uri = item.config.split.assignment_uri
    require(expected == item, "Bridge is only permitted to change validation roles.")
    uri = original.config.split.assignment_uri
    scoped_input(root, old, uri)
    payload, _ = read(root, uri, original.assignmentSha256, limit=512 << 20)
    converted = derive(original, pd.read_parquet(io.BytesIO(payload)), frame)
    require(converted.equals(actual), "Derived assignment differs from the approved bridge.")


def bridge(root: Path, checkout: Path, request: dict) -> dict:
    original = publication(root, request, legacy=True)
    cfg = configure(checkout, request, original)
    frame, source, assigned = validate_sources(root, request, original, cfg)
    result = derive(original, assigned, frame)
    # Validate the conversion with the producer before publishing any assignment.
    from tempfile import TemporaryDirectory

    payload = result.to_parquet(index=False)
    with TemporaryDirectory(prefix="bridge-") as work:
        pin = Path(work) / "roles.parquet"
        pin.write_bytes(payload)
        cfg.split.assignment_uri = str(pin)
        try:
            make_splits(frame, cfg, source)
        except ValueError as exc:
            raise ContractError(
                "Legacy validation cannot support five roles. Request a new approved assignment."
            ) from exc
    output = request["bridgeManifest"]
    assignment_uri = request["bridgeAssignmentUri"]
    manifest = request["inputManifest"]
    require(
        cloud(output) == cloud(manifest) == cloud(assignment_uri)
        and output.rsplit("/", 1)[0] == assignment_uri.rsplit("/", 1)[0] == manifest.rsplit("/", 1)[0],
        "Publish bridge evidence beside the original destination approval.",
    )
    artifact = publish(root, assignment_uri, payload, "application/vnd.apache.parquet")
    derived = original.model_copy(deep=True)
    derived.config.split.assignment_uri = artifact
    derived.assignmentSha256 = sha(payload)
    derived.bridge = provenance(original, request)
    derived.roles = "healthpipe-five"
    contents = encode(derived.model_dump(mode="json", by_alias=True))
    return {
        "inputManifest": publish(root, output, contents),
        "manifestSha256": sha(contents),
        "assignmentUri": artifact,
        "assignmentSha256": sha(payload),
        "bridge": derived.bridge,
    }
