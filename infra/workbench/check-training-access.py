"""Verify isolation as the actual training identities in the synthetic project.

This creates a single bounded Vertex custom job per route, serially. The program
uses GCS permission checks and metadata only. It never receives row content, a
service-account key, or the operator's token. Preserve the output directory to
reconcile an interrupted run without submitting the same probe twice.
"""

import argparse
import json
import re
import subprocess
import time
from pathlib import Path
from urllib.parse import urlencode
from uuid import uuid4

from verify import expect, request

HERE = Path(__file__).resolve().parent
PROJECT = "ml-lifecycle-dev"
REGION = "us-central1"
BASE = f"https://{REGION}-aiplatform.googleapis.com/v1/"
LOCATION = f"projects/{PROJECT}/locations/{REGION}"
JOBS = BASE + LOCATION + "/customJobs"
PROBE = """
import google.auth
import json
import sys
from google.auth.transport.requests import Request
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit

sys.path.insert(0, "/opt/app/infra/workbench")
from verify import bucket_permissions, expect, request

spec = json.loads(sys.argv[1])
creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
creds.refresh(Request())
expect(creds.service_account_email == spec['account'], "Unexpected training identity")
token = creds.token
counts = {"allowedBuckets": 0, "deniedBuckets": 0, "allowedPins": 0, "deniedPins": 0}
for route, values in spec["targets"].items():
    foreign = route != spec["own"]
    for bucket in ("inputs", "outputs"):
        bucket_permissions(token, values[bucket], create=foreign or bucket=="outputs", denied=foreign)
        counts["deniedBuckets" if foreign else "allowedBuckets"] += 1
    for ref in values["pins"]:
        pin = urlsplit(ref)
        url = ("https://storage.googleapis.com/storage/v1/b/" + quote(pin.netloc, safe="") +
               "/o/" + quote(pin.path.lstrip("/"), safe="") +
               "?fields=generation&generation=" + pin.fragment)
        try:
            result = request(token, url)
        except HTTPError as error:
            expect(foreign and error.code == 403, "Unexpected response for a pinned object")
            counts["deniedPins"] += 1
        else:
            expect(not foreign and result.get("generation") == pin.fragment, "Unexpected object access")
            counts["allowedPins"] += 1
print(json.dumps({"route":spec["own"], "checks":counts}), flush=True)
"""


def call(url, body=None):
    token = subprocess.check_output(["gcloud", "auth", "print-access-token"], text=True, timeout=30).strip()
    return request(token, url, body)


def pins(config, source):
    targets = {}
    runners = {}
    for key in ("dev", "qa", "prod"):
        s = next(p for p in config["profiles"] if p["id"] == key)["settings"]
        prefix = PROJECT + "-wb-" + ("" if key == "dev" else key + "-")
        runner = ("lifecycle-dev" if key == "dev" else "lifecycle-test-" + key) + "-runner"
        account = runner + "@" + PROJECT + ".iam.gserviceaccount.com"
        expect(
            s["project"] == PROJECT
            and s["region"] == REGION
            and s["runner"] == account
            and s["artifactRoot"] == f"gs://{prefix}artifacts/archives",
            "Unexpected synthetic route",
        )
        datasets = [d for d in config["datasets"] if d["environment"] == key]
        manifests = sorted(d["inputManifest"] for d in datasets)
        pattern = f"gs://{prefix}synthetic/approved/synthetic/{key}/[a-z]+[.]json#[0-9]+"
        expect(
            len(set(manifests)) == 3 and all(re.fullmatch(pattern, m) for m in manifests),
            "Expected three synthetic publications per environment",
        )
        targets[key] = {"inputs": prefix + "synthetic", "outputs": prefix + "artifacts", "pins": manifests}
        runners[key] = account
    expect(
        re.fullmatch(
            r"gs://ml-lifecycle-dev-wb-artifacts/archives/admission/dev/runs/"
            r"run-[0-9a-f-]{36}/bundle/estimator[.]joblib#[0-9]+",
            source,
        ),
        "Supply a pinned synthetic source estimator",
    )
    targets["dev"]["pins"].append(source)
    return targets, runners


def verify(route, account, targets, image, directory, submit):
    spec = {"own": route, "account": account, "targets": targets}
    filename = directory / (route + ".json")
    if not filename.exists():
        expect(submit, "No previous probe. Use --submit to start billable Vertex jobs.")
        label = "check-runner-" + route + "-" + uuid4().hex[:12]
        with filename.open("x") as stream:
            json.dump({"displayName": label, "image": image, "spec": spec}, stream)
        new = True
    else:
        new = False
    initial = json.loads(filename.read_text())
    label = initial["displayName"]
    expect(initial["image"] == image and initial["spec"] == spec, "Use a new directory for changed pins")
    expect(re.fullmatch(r"check-runner-[a-z]+-[0-9a-f]{12}", label), "Invalid probe id")
    query = urlencode({"filter": f'displayName="{label}"', "pageSize": 2})
    existing = call(JOBS + "?" + query).get("customJobs", [])
    if existing:
        expect(len(existing) == 1, "Ambiguous job identity. Inspect the recorded Vertex jobs.")
        job = existing[0]
    else:
        expect(new, "Interrupted submission. Recheck the recorded displayName before starting a new probe.")
        active = call(JOBS + "?" + urlencode({"pageSize": 30})).get("customJobs", [])
        expect(
            all(
                j["state"]
                in {"JOB_STATE_SUCCEEDED", "JOB_STATE_FAILED", "JOB_STATE_CANCELLED", "JOB_STATE_EXPIRED"}
                for j in active
            ),
            "Wait for active training to finish",
        )
        print("Starting", label, flush=True)
        job = call(
            JOBS,
            {
                "displayName": label,
                "labels": {"operation": "verify-training-iam", "environment": route},
                "jobSpec": {
                    "serviceAccount": account,
                    "scheduling": {"timeout": "600s"},
                    "workerPoolSpecs": [
                        {
                            "machineSpec": {"machineType": "e2-highmem-2"},
                            "replicaCount": "1",
                            "containerSpec": {
                                "imageUri": image,
                                "command": ["/opt/healthpipe/.venv/bin/python", "-c", PROBE],
                                "args": [json.dumps(spec, separators=(",", ":"))],
                            },
                        }
                    ],
                },
            },
        )
    deadline = time.monotonic() + 1200
    while job["state"] in {
        "JOB_STATE_QUEUED",
        "JOB_STATE_PENDING",
        "JOB_STATE_RUNNING",
        "JOB_STATE_UPDATING",
    }:
        expect(time.monotonic() < deadline, "Check the existing job before resuming")
        time.sleep(15)
        job = call(BASE + job["name"])
    container = job["jobSpec"]["workerPoolSpecs"][0]["containerSpec"]
    expect(
        job["jobSpec"]["serviceAccount"] == account
        and container["imageUri"] == image
        and container["command"][-1] == PROBE
        and json.loads(container["args"][0]) == spec,
        "Job differs from recorded probe",
    )
    result = {key: job.get(key) for key in ("displayName", "name", "state", "startTime", "endTime")}
    result.update(route=route, account=account, image=image)
    if job["state"] == "JOB_STATE_SUCCEEDED":
        result.update(
            allowedBuckets=2,
            deniedBuckets=4,
            allowedPins=len(targets[route]["pins"]),
            deniedPins=sum(len(t["pins"]) for k, t in targets.items() if k != route),
        )
    print(json.dumps(result), flush=True)
    (directory / (route + "-result.json")).write_text(json.dumps(result, indent=2) + "\n")
    expect(job["state"] == "JOB_STATE_SUCCEEDED", "Probe failed. Inspect the recorded job.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("source", help="Generation-pinned synthetic Dev admission estimator URI")
    parser.add_argument("--submit", action="store_true", help="Allow one new job per missing route")
    args = parser.parse_args()
    config = json.loads(subprocess.check_output(["terraform", "output", "-json", "configuration"], cwd=HERE))
    image = json.loads((HERE / "service.tfvars.json").read_text())["application"]["image"]
    expect(
        re.fullmatch(
            r"us-central1-docker[.]pkg[.]dev/foundation-main-42jk/lifecycle-images/"
            r"workbench@sha256:[a-f0-9]{64}",
            image,
        ),
        "Unexpected probe image",
    )
    targets, runners = pins(config, args.source)
    args.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    for route, account in runners.items():
        verify(route, account, targets, image, args.directory, args.submit)


if __name__ == "__main__":
    main()
