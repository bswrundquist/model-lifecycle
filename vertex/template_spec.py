"""Resolve a pinned KFP executable and expose its report as a trial DAG output."""

import hashlib
import json
import re
import subprocess
import sys
from copy import deepcopy
from pathlib import Path
from urllib.request import Request, urlopen

import yaml

BUNDLED = Path(__file__).with_name("model-lifecycle-smoke.yaml")


def load_spec(*, template: str, runner: str | None = None) -> dict:
    if template.startswith("local:sha256:"):
        contents = BUNDLED.read_bytes()
        if template != "local:sha256:" + hashlib.sha256(contents).hexdigest():
            raise ValueError("The bundled pipeline differs from its registered digest.")
    else:
        if not re.fullmatch(
            r"https://[a-z0-9-]+-kfp\.pkg\.dev/[a-z0-9-]+/[a-z0-9-]+/[a-z0-9-]+/sha256:[0-9a-f]{64}",
            template,
        ):
            raise ValueError("Template URI requires a digest-qualified KFP package.")
        args = ["gcloud", "auth", "print-access-token"]
        if runner:
            region = template.split("/")[2].removesuffix("-kfp.pkg.dev")
            project, repository = template.split("/")[3:5]
            policy = json.loads(
                subprocess.check_output(
                    [
                        "gcloud",
                        "artifacts",
                        "repositories",
                        "get-iam-policy",
                        repository,
                        "--project",
                        project,
                        "--location",
                        region,
                        "--format=json",
                    ],
                    text=True,
                )
            )
            direct_reader = any(
                not grant.get("condition")
                and grant["role"] == "roles/artifactregistry.reader"
                and "serviceAccount:" + runner in grant["members"]
                for grant in policy.get("bindings", [])
            )
            if not direct_reader:
                args.append("--impersonate-service-account=" + runner)
        token = subprocess.check_output(args, text=True).strip()
        request = Request(template, headers={"Authorization": "Bearer " + token})
        with urlopen(request, timeout=30) as response:
            contents = response.read(4 * 1024 * 1024 + 1)
        if len(contents) > 4 * 1024 * 1024:
            raise ValueError("Template exceeds the 4 MiB compiled spec limit.")
    if hashlib.sha256(contents).hexdigest() != template.rsplit(":", 1)[-1]:
        raise ValueError("Resolved template bytes differ from the registered SHA-256.")
    spec = yaml.safe_load(contents)
    inspect_spec(spec=spec)
    return spec


def inspect_spec(*, spec: dict) -> str:
    root = spec["root"]
    inputs = root.get("inputDefinitions", {})
    params = inputs.get("parameters", {})
    if params.get("inputs_manifest", {}).get("parameterType") != "STRUCT":
        raise ValueError("inputs_manifest must be an object parameter.")
    if inputs.get("artifacts") or set(params) - {
        "inputs_manifest",
        "training_parameters",
    }:
        raise ValueError("The template declares unsupported launch arguments.")
    tuning = params.get("training_parameters")
    if tuning is not None and (
        tuning.get("parameterType") != "STRUCT" or "defaultValue" not in tuning
    ):
        raise ValueError("training_parameters requires an object default.")
    publishers = [
        task_id
        for task_id, task in root["dag"]["tasks"].items()
        if "challenger"
        in spec["components"][task["componentRef"]["name"]]
        .get("outputDefinitions", {})
        .get("artifacts", {})
    ]
    if len(publishers) != 1:
        raise ValueError("Declare one task with a challenger output in the root DAG.")
    return publishers[0]


def trial_spec(*, spec: dict) -> dict:
    """Keep the recipe intact inside a component with a dedicated trial output."""
    publisher = inspect_spec(spec=spec)
    wrapped = deepcopy(spec)
    recipe = wrapped["root"]
    key = "comp-model-lifecycle-trial"
    if key in wrapped["components"]:
        raise ValueError("The trial component name is reserved.")
    recipe.setdefault("outputDefinitions", {}).setdefault("artifacts", {})["trial"] = {
        "artifactType": {"schemaTitle": "system.Artifact", "schemaVersion": "0.0.1"}
    }
    recipe["dag"].setdefault("outputs", {}).setdefault("artifacts", {})["trial"] = {
        "artifactSelectors": [
            {"producerSubtask": publisher, "outputArtifactKey": "challenger"}
        ]
    }
    wrapped["components"][key] = recipe
    wrapped["root"] = {
        "inputDefinitions": recipe["inputDefinitions"],
        "dag": {
            "tasks": {
                "fit-trial": {
                    "taskInfo": {"name": "fit-trial"},
                    "componentRef": {"name": key},
                    "cachingOptions": {},
                    "inputs": {
                        "parameters": {
                            name: {"componentInputParameter": name}
                            for name in recipe["inputDefinitions"]["parameters"]
                        }
                    },
                }
            }
        },
    }
    return wrapped


if __name__ == "__main__":
    spec = load_spec(template=sys.argv[1], runner=sys.argv[2])
    print(
        json.dumps(
            spec["root"]["inputDefinitions"]["parameters"]
            .get("training_parameters", {})
            .get("defaultValue", {})
        )
    )
