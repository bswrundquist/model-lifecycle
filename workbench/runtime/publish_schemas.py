"""Regenerate the public data-publication, native configuration and normalized receipt contracts."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from datasets import Publication
from healthpipe.config import Config
from jsonschema import Draft202012Validator

DRAFT = "https://json-schema.org/draft/2020-12/schema"
ROOT = Path(__file__).with_name("schemas")
TEXT = {"type": "string", "minLength": 1}
COUNT = {"type": "integer", "minimum": 0}
HASH = {"type": "string", "pattern": "^[0-9a-f]{64}$"}
METRICS = {"type": "object", "additionalProperties": {"type": ["number", "null"]}}
OBJECT = {"type": "object"}
ARTIFACT = {"$ref": "#/$defs/Artifact"}


def obj(properties: dict, *, strict=True) -> dict:
    return {
        "type": "object",
        "required": list(properties),
        "properties": properties,
        "additionalProperties": not strict,
    }


def array(element: dict):
    return {"type": "array", "items": element}


def receipt() -> dict:
    artifact = obj(
        {
            "kind": TEXT,
            "path": TEXT,
            "uri": TEXT,
            "generation": {"type": "string", "pattern": "^([1-9][0-9]*|[a-f0-9]{64})$"},
            "sha256": HASH,
            "size": COUNT,
            "contentType": TEXT,
        }
    )
    role = obj(
        {
            "name": {"enum": ["train", "tune", "calibration", "threshold", "test"]},
            "used": {"type": "boolean"},
            "rows": COUNT,
            "patients": COUNT,
            "meaning": TEXT,
        }
    )
    config = Config.model_json_schema()
    defs = {**config.pop("$defs"), "NativeConfig": config, "Artifact": artifact}
    schema = obj(
        {
            "ok": {"const": True},
            "adapter": {"const": "healthpipe-v1"},
            "schemaVersion": {"const": 1},
            "producer": {"const": "healthpipe"},
            "model": TEXT,
            "environment": TEXT,
            "runId": TEXT,
            "attempt": {"type": "integer", "minimum": 1},
            "operationId": TEXT,
            "job": TEXT,
            "startedAt": {"type": "string", "format": "date-time"},
            "finishedAt": {"type": "string", "format": "date-time"},
            "task": {"enum": ["binary", "multiclass", "regression"]},
            "target": TEXT,
            "archiveUri": TEXT,
            "template": obj(
                {
                    "uri": TEXT,
                    "sha256": HASH,
                    "entryPoint": TEXT,
                    "commit": TEXT,
                    "cache": {"const": False},
                    "resources": obj({"cpu": COUNT, "memory": COUNT}),
                    "renderImage": TEXT,
                    "trainImage": TEXT,
                    "trainerTask": TEXT,
                },
                strict=False,
            ),
            "requested": OBJECT,
            "parameters": obj({"config_uri": TEXT, "run_id": TEXT}),
            "config": {"$ref": "#/$defs/NativeConfig"},
            "configUri": TEXT,
            "configSha256": HASH,
            "dataset": obj(
                {
                    "inputManifest": TEXT,
                    "manifestSha256": HASH,
                    "fingerprint": HASH,
                    "rows": COUNT,
                    "shards": array(
                        obj(
                            {
                                "uri": TEXT,
                                "sha256": HASH,
                                "size": COUNT,
                                "generation": {"type": ["string", "null"]},
                            }
                        )
                    ),
                },
                strict=False,
            ),
            "split": obj(
                {
                    "strategy": TEXT,
                    "id": HASH,
                    "uri": TEXT,
                    "roles": {**array(role), "minItems": 5, "maxItems": 5},
                },
                strict=False,
            ),
            "basis": obj(
                {
                    "id": HASH,
                    "cohortSha256": HASH,
                    "patients": COUNT,
                    "rows": COUNT,
                    "metricImplementation": OBJECT,
                    "operatingRule": TEXT,
                },
                strict=False,
            ),
            "selectedModel": obj(
                {"id": HASH, "family": TEXT, "trial": COUNT, "parameters": OBJECT}, strict=False
            ),
            "runtime": obj(
                {
                    "loader": TEXT,
                    "lockSha256": HASH,
                    "dependencies": OBJECT,
                    "policy": OBJECT,
                    "manifest": ARTIFACT,
                    "estimator": ARTIFACT,
                    "fixture": ARTIFACT,
                    "expectedOutput": ARTIFACT,
                    "inputSchema": array(OBJECT),
                    "outputSchema": array(OBJECT),
                },
                strict=False,
            ),
            "metrics": METRICS,
            "internal": METRICS,
            "internalName": TEXT,
            "internalPolicy": TEXT,
            "dummy": METRICS,
            "undefinedReasons": OBJECT,
            "uncertainty": OBJECT,
            "trials": {**array(OBJECT), "maxItems": 100},
            "trialSummary": obj(
                {
                    "requested": COUNT,
                    "total": COUNT,
                    "completed": COUNT,
                    "failed": COUNT,
                    "truncated": {"type": "boolean"},
                    "artifact": ARTIFACT,
                }
            ),
            "execution": array(obj({"step": TEXT, "at": TEXT})),
            "completion": OBJECT,
            "artifacts": array(ARTIFACT),
            "card": ARTIFACT,
            "parity": {"const": True},
        }
    )
    return {"$defs": defs, **schema}


def schemas():
    return {
        "publication-v1": Publication.model_json_schema(by_alias=True),
        "healthpipe-config-v1": Config.model_json_schema(),
        "healthpipe-receipt-v1": receipt(),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    for name, schema in schemas().items():
        generated = {"$schema": DRAFT, "$id": f"urn:model-lifecycle:{name}", **schema}
        Draft202012Validator.check_schema(generated)
        path = ROOT / f"{name}.schema.json"
        encoded = json.dumps(generated, indent=2, ensure_ascii=False) + "\n"
        if args.check:
            if path.read_text() != encoded:
                raise ValueError(f"Schema differs from checked-in version: {path}")
        else:
            ROOT.mkdir(parents=True, exist_ok=True)
            path.write_text(encoded)
        print(path.name)


if __name__ == "__main__":
    main()
