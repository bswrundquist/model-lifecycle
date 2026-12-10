"""Resolve an approved binding and input pins for one model and operation."""

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def resolve(
    *, stage: str, revision: str | None = None, historical: bool = False,
    compatible_project: str | None = None,
) -> dict:
    registry = json.loads((ROOT / "infra/stage-bindings.json").read_bytes())
    binding = registry["bindings"][registry["active"][stage]]
    if revision and revision != binding["revision"] and (historical or compatible_project):
        original = next(
            (
                b
                for b in {
                    **registry["bindings"],
                    **registry.get("archive", {}),
                }.values()
                if b["stage"] == stage and b["revision"] == revision
            ),
            {},
        )
        if historical:
            binding = original
        elif (
            compatible_project in original.get("horizons", {})
            and compatible_project in binding["horizons"]
            and original["horizons"][compatible_project] == binding["horizons"][compatible_project]
            and {k: v for k, v in original.items() if k not in ("revision", "horizons")}
            == {k: v for k, v in binding.items() if k not in ("revision", "horizons")}
        ):
            binding = original
    if not binding or (revision and revision != binding["revision"]):
        raise ValueError("Cloud binding changed. Refresh the selected environment.")
    return binding


def target_contract(*, project: str, inputs: dict) -> tuple[str, int]:
    if "target" in inputs or "horizon" in inputs:
        target, horizon = inputs.get("target"), inputs.get("horizon")
        if isinstance(target, str) and target and type(horizon) is int and horizon > 0:
            return target, horizon
    else:
        # Older bindings stored the hospitalization horizon only in the project ID.
        match = re.fullmatch(r"hospitalization-(30|60|90)d", project)
        if match:
            return f"hospitalized_{match[1]}d", int(match[1])
    raise ValueError(f"No valid bound target and horizon for project {project}.")


def same_pin(ref: dict, pin: dict) -> bool:
    """Two references name the same immutable object, whether or not they carry created_at."""
    return all(ref.get(key) == pin.get(key) for key in ("uri", "generation", "sha256"))


def launch_route(receipt: dict | None, *, revision: str | None, historical: bool = False,
                 compatible_project: str | None = None) -> tuple[dict, str]:
    """The binding and stage a launch runs in. Dev launches use the Dev horizon pins.

    QA and Prod launches rerun the Dev recipe on the data promoted with their handoff, so their
    receipt carries its own pins.
    """
    stage = (receipt or {}).get("stage") or "dev"
    if stage not in ("dev", "qa", "prod"):
        raise ValueError("Unknown launch stage.")
    return resolve(stage=stage, revision=revision, historical=historical,
                   compatible_project=compatible_project if stage == "dev" else None), stage
