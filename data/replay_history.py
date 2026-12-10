# /// script
# requires-python = ">=3.11"
# dependencies = ["google-cloud-storage==3.1.0"]
# ///
"""Shadow-register original verified Dev facts in the standalone Dev catalog."""

import json
import subprocess
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor

from google.cloud import storage
from objects import sha
from registration import APP, TABLES, register

MODELS = ["hospitalization-30d", "hospitalization-60d", "hospitalization-90d"]


def object_pins(value: object) -> Iterator[dict]:
    if isinstance(value, list):
        for item in value:
            yield from object_pins(item)
    elif isinstance(value, dict):
        if all(x in value for x in ("uri", "generation", "sha256")):
            yield value
        else:
            for item in value.values():
                yield from object_pins(item)


def main() -> None:
    registry = json.loads((APP / "infra/stage-bindings.json").read_bytes())["bindings"]
    source = registry["dev-shared"]
    target = registry["dev-standalone"]
    client = storage.Client(project=target["project"])
    record = {}
    for dataset in ("model_lifecycle_schema_trial_01", "model_lifecycle_dev"):
        rows = {}
        for key, table in TABLES.items():
            query = f"SELECT TO_JSON_STRING(t) AS fact FROM `{source['project']}.{dataset}.{table}` t WHERE model_project_id IN UNNEST(@models)"
            found = json.loads(
                subprocess.check_output(
                    [
                        "bq",
                        "--quiet",
                        "--format=json",
                        f"--project_id={source['project']}",
                        f"--location={source['region']}",
                        "query",
                        "--use_legacy_sql=false",
                        "--maximum_bytes_billed=1073741824",
                        "--parameter=models:ARRAY<STRING>:" + json.dumps(MODELS),
                        query,
                    ]
                )
            )
            rows[key] = [json.loads(item["fact"]) for item in found]
        pins = {(p["uri"], p["generation"], p["sha256"]) for p in object_pins(rows)}

        def verify(pin: tuple[str, str, str]) -> None:
            uri, generation, digest = pin
            bucket, _, obj = uri.removeprefix("gs://").partition("/")
            if bucket not in {
                registry["dev-shared"]["dataBucket"],
                registry["dev-shared"]["artifactBucket"],
            }:
                raise ValueError("Unregistered historical bucket: " + bucket)
            content = (
                client.bucket(bucket)
                .blob(obj, generation=int(generation))
                .download_as_bytes(if_generation_match=int(generation))
            )
            if sha(content) != digest:
                raise ValueError("Immutable evidence differs: " + uri)

        with ThreadPoolExecutor(8) as pool:
            list(pool.map(verify, sorted(pins)))
        register(binding=target, rows=rows)
        record[dataset] = {
            "counts": {k: len(v) for k, v in rows.items()},
            "verified_pins": len(pins),
        }
    (APP / "infra/migration/historical-replay.json").write_text(
        json.dumps(record, indent=2) + "\n"
    )


if __name__ == "__main__":
    main()
