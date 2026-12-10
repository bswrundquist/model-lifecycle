"""Change one stage's write selection after reconciliation or restore its previous selection."""

import argparse
import fcntl
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile

DEFAULT = Path(__file__).resolve().parents[1] / "stage-bindings.json"


def select(*, registry: Path, stage: str, destination: str, expected: str) -> dict:
    with (registry.parent / ".binding-write.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        document = json.loads(registry.read_bytes())
        current = document["active"][stage]
        if current != expected:
            raise ValueError(
                f"Expected {expected}, found {current}. Re-read the active binding."
            )
        next_key = f"{stage}-{destination}"
        target = document["bindings"][next_key]
        if target["stage"] != stage or (stage == "dev" and not target["horizons"]):
            raise ValueError("The destination has no compatible publication.")
        if current != next_key:
            document["active"][stage] = next_key
            with NamedTemporaryFile("w", dir=registry.parent, delete=False) as temp:
                json.dump(document, temp, indent=2)
                temp.write("\n")
                temp.flush()
                os.fsync(temp.fileno())
            os.replace(temp.name, registry)
        return {
            "stage": stage,
            "previous": current,
            "active": next_key,
            "revision": target["revision"],
        }


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("stage", choices=("dev", "qa", "prod"))
    args.add_argument("destination", choices=("shared", "standalone"))
    args.add_argument("--expected", required=True)
    args.add_argument("--registry", type=Path, default=DEFAULT)
    opts = args.parse_args()
    print(
        json.dumps(
            select(
                registry=opts.registry,
                stage=opts.stage,
                destination=opts.destination,
                expected=opts.expected,
            )
        )
    )
