#!/usr/bin/env python3
"""Bind reviewed image digests and real synthetic publication receipts to the example models."""
import argparse
import json
import re
from pathlib import Path

EXAMPLE = Path(__file__).parent / "examples/registration.json"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def materialize(layout, inventory, directory):
    require(re.fullmatch(r"[a-f0-9]{40}", inventory["commit"]), "Use the full approved Git commit")
    templates = inventory.get("templates", {})
    require(set(templates) <= {p["entryPoint"] for p in layout["pipelines"]}, "Unknown template entry point")
    for pipeline in layout["pipelines"]:
        pipeline.update(
            commit=inventory["commit"],
            trainImage=inventory[pipeline["entryPoint"]],
            renderImage=inventory["nbconvert"],
        )
        for key in ("trainImage", "renderImage"):
            digest = pipeline[key]
            require(re.fullmatch(r"[a-z0-9.-]+/[a-zA-Z0-9_./-]+@sha256:[a-f0-9]{64}", digest)
                    and not digest.endswith("0" * 64), "Use real approved image digests")
        if pipeline["entryPoint"] in templates:
            template = templates[pipeline["entryPoint"]]
            uri = template.get("templateUri", "")
            digest = template.get("templateSha256", "")
            require(re.fullmatch(r"gs://[a-z0-9.-]+/[^?#]+#[1-9][0-9]*", uri),
                    "A precompiled template needs a generation-pinned GCS URI")
            require(re.fullmatch(r"[a-f0-9]{64}", digest) and digest != "0" * 64,
                    "A precompiled template needs an approved SHA-256")
            pipeline.update(templateUri=uri, templateSha256=digest)
    datasets = {row["id"]: row for row in layout["datasets"]}
    for binding in layout["bindings"]:
        row = datasets[binding["dataset"]]
        route = binding["route"]
        require(re.fullmatch(r"[a-z][a-z0-9-]*", route), "Invalid route identifier")
        publication = json.loads((directory / f"{route}.json").read_text())
        require(publication.get("ok") is True, f"Missing successful publication for {route}")
        metadata = publication["datasets"][row["task"]]
        for key in ("environment", "task", "target", "split", "sensitivity", "contractVersion"):
            require(row[key] == metadata[key], f"Different {key} for {row['id']}")
        require(re.fullmatch(r"gs://[a-z0-9.-]+/[^?#]+#[1-9][0-9]*", metadata["inputManifest"]),
                f"Generation missing for {row['id']}")
        require(all(re.fullmatch(r"[a-f0-9]{64}", metadata[key]) and metadata[key] != "0" * 64
                    for key in ("manifestSha256", "fingerprint")), f"Missing digest for {row['id']}")
        # Never carry unknown publication fields or patient observations into a configuration.
        for key in ("dataProject", "inputManifest", "manifestSha256", "fingerprint", "rows", "features", "owner"):
            row[key] = metadata[key]
    return layout


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--images", type=Path, required=True, help="JSON commit + entry point to immutable Docker reference")
    parser.add_argument("--publications", type=Path, required=True, help="Directory of ROUTE.json publisher receipts")
    args = parser.parse_args()
    result = materialize(json.loads(EXAMPLE.read_text()), json.loads(args.images.read_text()), args.publications)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
