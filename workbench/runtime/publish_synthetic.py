"""Publish only generated fixtures using operator ADC and create-only, generation-pinned GCS writes."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from pins import cloud, encode, publish, read, require, safe_path, sha, slug
from worker import checkout_for


def upload(root: Path, destination: str, prepared: dict) -> dict:
    """Only accepted input is the fresh artifact from fixtures.prepare inside this process."""
    destination = safe_path(root, destination.rstrip("/"), destination=True)
    require(
        cloud(destination) and urlsplit(destination).path.strip("/"), "Provide a GCS bucket and test prefix."
    )
    table = None
    datasets = {}
    for kind, data in prepared["datasets"].items():
        require(
            data["sensitivity"] == "synthetic" and data["owner"] == "Synthetic test publisher",
            "The test publisher only accepts its own synthetic fixtures.",
        )
        folder = root / "synthetic" / data["environment"]
        prefix = f"{destination}/synthetic/{data['environment']}"
        body, _ = read(root, data["inputManifest"], data["manifestSha256"])
        envelope = json.loads(body)
        if table is None:
            raw, _ = read(root, envelope["inputUri"], envelope["inputSha256"])
            objects = []
            for index, reference in enumerate(json.loads(raw)["objects"]):
                require(
                    Path(reference["uri"]) == folder / f"part-{index}.parquet", "Unexpected source shard."
                )
                payload, _ = read(root, reference["uri"], reference["sha256"])
                uri = publish(
                    root, f"{prefix}/part-{index}.parquet", payload, "application/vnd.apache.parquet"
                )
                objects.append({"uri": uri, "sha256": sha(payload)})
            manifest = encode({"schema_version": 1, "objects": objects})
            table = (publish(root, f"{prefix}/table.json", manifest), sha(manifest))
        envelope["inputUri"], envelope["inputSha256"] = table
        split = envelope["config"]["split"]
        require(Path(split["assignment_uri"]) == folder / f"{kind}-roles.parquet", "Unexpected assignment.")
        roles, _ = read(root, split["assignment_uri"], envelope["assignmentSha256"])
        split["assignment_uri"] = publish(
            root, f"{prefix}/{kind}-roles.parquet", roles, "application/vnd.apache.parquet"
        )
        contents = encode(envelope)
        datasets[kind] = {
            **data,
            "inputManifest": publish(root, f"{prefix}/{kind}.json", contents),
            "manifestSha256": sha(contents),
        }
    return {"ok": True, "datasets": datasets}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--destination", required=True, help="gs://bucket/test-prefix owned by the test publisher"
    )
    parser.add_argument(
        "--data-project", required=True, help="Owning project ID for this synthetic data bucket"
    )
    parser.add_argument("--environment", required=True, help="Destination environment ID")
    args = parser.parse_args()
    project = slug("data project", args.data_project)
    environment = slug("environment", args.environment)
    require(not os.getenv("STORAGE_EMULATOR_HOST"), "Use ADC for the target test bucket.")
    checkout = checkout_for(None)
    from fixtures import prepare
    from google.cloud.storage import Client

    require(cloud(args.destination), "The publisher needs an explicitly configured test GCS prefix.")
    bucket = Client(project=project).get_bucket(urlsplit(args.destination).netloc)
    require(
        bucket.iam_configuration.uniform_bucket_level_access_enabled
        and bucket.iam_configuration.public_access_prevention == "enforced",
        "Enforce private uniform bucket IAM before publishing synthetic inputs.",
    )
    with TemporaryDirectory(prefix="test-publisher-") as scratch:
        root = Path(scratch).resolve()
        generated = prepare(root, checkout, {"environment": environment, "dataProject": project})
        print(json.dumps(upload(root, args.destination, generated), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
