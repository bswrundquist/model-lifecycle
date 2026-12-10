# /// script
# requires-python = ">=3.11"
# dependencies = ["pyyaml==6.0.2", "google-cloud-storage==3.1.0"]
# ///
"""Submit one named Dev job using the resources provisioned by Terraform."""

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from template_spec import load_spec, trial_spec

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from data.routing import launch_route, same_pin, target_contract


def verify_inputs(
    *, project: str, inputs: dict, manifest: dict, dataset: dict, assignment: dict
) -> None:
    target, horizon = target_contract(project=project, inputs=inputs)
    if (
        not same_pin(manifest["dataset"], inputs["dataset"])
        or not same_pin(manifest["assignment"], inputs["assignment"])
        or not same_pin(assignment["dataset"], inputs["dataset"])
        or assignment["strategy"] != "patient_time"
        or manifest["strategy"] != "patient_time"
        or dataset["project"] != project
        or dataset["prediction_horizon_days"] != horizon
        or dataset["target"] != target
        or manifest["target"] != dataset["target"]
        or manifest["features"] != dataset["features"]
    ):
        raise ValueError(
            "The pinned dataset, split, target or feature contract differs from the selected horizon."
        )


def same_submission(*, job: dict, payload: dict) -> bool:
    expected = payload["runtimeConfig"]
    actual = job.get("runtimeConfig", {})
    if (
        job.get("serviceAccount") != payload["serviceAccount"]
        or any(job.get("labels", {}).get(k) != v for k, v in payload["labels"].items())
        or actual.get("gcsOutputDirectory") != expected["gcsOutputDirectory"]
        or actual.get("parameterValues") != expected["parameterValues"]
        or job.get("templateUri") != payload.get("templateUri")
    ):
        return False
    if "pipelineSpec" not in payload:
        return True
    spec = dict(job.get("pipelineSpec") or {})
    # Vertex also returns the same deploymentSpec serialized as a typed deploymentConfig.
    if "deploymentConfig" in spec and "deploymentConfig" not in payload["pipelineSpec"]:
        duplicate = spec.pop("deploymentConfig")
        if duplicate != {
            "@type": "type.googleapis.com/ml_pipelines.PipelineDeploymentConfig",
            **spec.get("deploymentSpec", {}),
        }:
            return False
    return spec == payload["pipelineSpec"]


def make_payload(
    *,
    config: dict,
    model_project: str,
    receipt: dict | None,
    canonical_receipt: str | None = None,
    inputs: dict | None = None,
) -> dict:
    inputs = inputs or config["horizons"][model_project]
    root = config["root"].replace("{model}", model_project)
    template = config["template"]
    labels = {"ml_project": model_project, "ml_binding": config["revision"]}
    parameters = {"inputs_manifest": inputs["input"]}
    if receipt:
        request = receipt["request"]
        if (
            request["project"] != model_project
            or request["binding"] != config["revision"]
            or receipt["pins"] != inputs
            or receipt["runner"] != config["runner"]
            or receipt["root"] != root
            or receipt["cloudProject"] != config["project"]
            or receipt["region"] != config["region"]
            or request["input"] != inputs["input"]["sha256"]
        ):
            raise ValueError(
                "The launch receipt differs from its frozen route or split."
            )
        template = receipt["recipe"]["template"]
        if template.split(":")[-1] != receipt["recipe"]["digest"]:
            raise ValueError("The launch receipt identifies another template digest.")
        # Reuse the server's original bytes, including its representation of numeric parameters.
        serialized = canonical_receipt or json.dumps(
            receipt, sort_keys=True, ensure_ascii=False, separators=(",", ":")
        )
        labels.update(
            ml_purpose=receipt["kind"],
            ml_receipt=hashlib.sha256(serialized.encode()).hexdigest()[:63],
        )
        if receipt.get("parameters"):
            parameters["training_parameters"] = receipt["parameters"]
    labels["ml_template"] = template.split(":")[-1][:60]
    payload = {
        "displayName": f"{model_project} "
        + (receipt["kind"] if receipt else "challenger"),
        "serviceAccount": config["runner"],
        "runtimeConfig": {
            "gcsOutputDirectory": root.rstrip("/"),
            "parameterValues": parameters,
        },
        "labels": labels,
    }
    if receipt and receipt["kind"] == "trial":
        payload["pipelineSpec"] = trial_spec(spec=load_spec(template=template))
    elif template.startswith("local:"):
        payload["pipelineSpec"] = load_spec(template=template)
    else:
        payload["templateUri"] = template
    return payload


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--job-id", required=True, help="Unique lowercase Vertex job ID"
    )
    parser.add_argument(
        "--model-project",
        help="Model project ID with a published input on the selected Dev binding",
        default="hospitalization-30d",
    )
    parser.add_argument("--binding")
    receipts = parser.add_mutually_exclusive_group()
    receipts.add_argument(
        "--receipt", help="Frozen server-owned launch receipt, as JSON"
    )
    receipts.add_argument(
        "--canonical-receipt",
        help="Exact JSON bytes serialized by the workspace server",
    )
    parser.add_argument("--reconcile-only", action="store_true")
    args = parser.parse_args()
    raw = args.canonical_receipt or args.receipt
    receipt = json.loads(raw) if raw else None
    if receipt and receipt["request"]["id"] != args.job_id:
        parser.error("Request ID differs from the receipt.")
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,126}[a-z0-9]", args.job_id):
        parser.error("Use a 2–128 character lowercase job ID beginning with a letter.")
    from data.objects import GcsStore

    config, stage = launch_route(
        receipt, revision=args.binding, historical=args.reconcile_only,
        compatible_project=args.model_project if receipt else None,
    )
    project, region = config["project"], config["region"]
    if args.model_project not in config["horizons"]:
        parser.error("Select a model project with a published input on this binding.")
    # QA and Prod train on the data promoted with their handoff, pinned in the receipt.
    inputs = receipt["pins"] if stage != "dev" else config["horizons"][args.model_project]
    store = GcsStore.open(
        root=f"gs://{config['dataBucket']}/{args.model_project}", project=project
    )
    manifest = json.loads(store.get(inputs["input"]))
    verify_inputs(
        project=args.model_project,
        inputs=inputs,
        manifest=manifest,
        dataset=json.loads(store.get(inputs["dataset"])),
        assignment=json.loads(store.get(inputs["assignment"])),
    )
    payload = make_payload(
        config=config,
        model_project=args.model_project,
        receipt=receipt,
        canonical_receipt=args.canonical_receipt,
        inputs=inputs,
    )
    endpoint = f"https://{region}-aiplatform.googleapis.com/v1/projects/{project}/locations/{region}/pipelineJobs"
    token = subprocess.check_output(
        ["gcloud", "auth", "print-access-token"], text=True
    ).strip()
    req = Request(
        f"{endpoint}?pipelineJobId={args.job_id}",
        data=json.dumps(payload).encode(),
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
        },
    )

    def reconcile() -> dict:
        existing = Request(
            f"{endpoint}/{args.job_id}", headers={"Authorization": "Bearer " + token}
        )
        try:
            with urlopen(existing, timeout=60) as response:
                job = json.load(response)
        except HTTPError as err:
            if args.reconcile_only and err.code == 404:
                parser.exit(
                    3,
                    "The original job does not exist. Review the current route and request a new launch.\n",
                )
            raise
        if not same_submission(job=job, payload=payload):
            parser.exit(3, "The job ID belongs to a different submission.\n")
        return job

    if args.reconcile_only:
        job = reconcile()
    else:
        try:
            with urlopen(req, timeout=60) as response:
                job = json.load(response)
        except HTTPError as err:
            if err.code != 409 or not (receipt or args.job_id.startswith("ml-ui-")):
                parser.exit(
                    3 if err.code in (400, 403, 404, 422) else 1,
                    json.load(err)["error"]["message"] + "\n",
                )
            job = reconcile()
    print(job["name"])
    print(
        f"https://console.cloud.google.com/vertex-ai/locations/{region}/pipelines/runs/{args.job_id}?project={project}"
    )


if __name__ == "__main__":
    main()
