#!/usr/bin/env python3
"""Read-only checks against an explicit Terraform verification_plan.

No writes, IAM changes, object listings, row reads or job submission. Pass the
operator's ADC through the approved application identities. Only bounded,
generation-pinned publication and template metadata may be downloaded.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from urllib.error import HTTPError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class RejectRedirects(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


http = build_opener(RejectRedirects)
checks = []


def checked(name, operation):
    try:
        result = operation()
    except HTTPError as e:
        checks.append({"check": name, "status": "failed", "reason": f"HTTP {e.code}"})
    except ValueError as e:
        checks.append({"check": name, "status": "failed", "reason": str(e)[:200]})
    except Exception as e:
        # Never print a raw HTTP request, response, authorization header or token.
        checks.append({"check": name, "status": "failed", "reason": type(e).__name__})
    else:
        checks.append({"check": name, "status": "verified"})
        return result
    return None


def expect(condition, explanation):
    if not condition:
        raise ValueError(explanation)


def request(token, url, body=None, raw=False):
    parsed = urlsplit(url)
    expect(parsed.scheme == "https" and parsed.netloc.endswith(".googleapis.com") and
           not parsed.username and not parsed.password, "Unexpected API endpoint")
    req = Request(url, headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
                  data=None if body is None else json.dumps(body).encode())
    with http.open(req, timeout=20) as response:
        payload = response.read(2_000_001)
    expect(len(payload) <= 2_000_000, "Response exceeds verification limit")
    return payload if raw else json.loads(payload)


def impersonate(token, email):
    expect(re.fullmatch(r"[a-z][a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com", email),
           "Invalid service account")
    url = "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/" + quote(email) + ":generateAccessToken"
    return request(token, url, {"scope": ["https://www.googleapis.com/auth/cloud-platform"],
                                "lifetime": "600s"})["accessToken"]


def test(token, url, permissions):
    result = request(token, url + ":testIamPermissions", {"permissions": permissions})
    missing = set(permissions) - set(result.get("permissions", []))
    expect(not missing, "Missing " + ", ".join(sorted(missing)))


def database(token, store, region):
    project = quote(store["project"], safe="")
    database_id = quote(store["database"], safe="")
    base = f"https://firestore.googleapis.com/v1/projects/{project}/databases/{database_id}"
    metadata = request(token, base)
    expect(metadata["type"] == "FIRESTORE_NATIVE" and metadata["locationId"] == region,
           "Firestore database type or region differs")
    # listCollectionIds returns collection names and never document payloads.
    request(token, base + "/documents:listCollectionIds", {"pageSize": 1})


def catalog(token, store, worker):
    url = f"https://bigquery.googleapis.com/bigquery/v2/projects/{store['catalogProject']}/datasets/{store['dataset']}"
    expect(request(token, url)["location"].lower() == store["location"].lower(), "Catalog location differs")
    for name in ("wb_raw_v1", "wb_canonical_v1", "wb_current_v1", "wb_conflicts_v1"):
        permissions = ["bigquery.tables.get", "bigquery.tables.getData"]
        if worker and name == "wb_raw_v1":
            permissions.append("bigquery.tables.updateData")
        test(token, url + "/tables/" + name, permissions)
    test(token, "https://cloudresourcemanager.googleapis.com/v1/projects/" + store["queryProject"],
         ["bigquery.jobs.create"])


def bucket_permissions(token, name, create=False, denied=False):
    required = ["storage.objects.get", "storage.objects.list"]
    if create:
        required.append("storage.objects.create")
    base = "https://storage.googleapis.com/storage/v1/b/" + quote(name, safe="")
    payload = request(token, base + "/iam/testPermissions?" + urlencode({"permissions": required}, doseq=True))
    granted = set(payload.get("permissions", []))
    if denied:
        expect(not granted, "Unexpected access to another environment")
    else:
        expect(granted.issuperset(required), "Missing " + ", ".join(sorted(set(required) - granted)))


def bucket(token, route, output):
    uri, owner = ("artifactRoot", "artifactProject") if output else ("dataRoot", "dataProject")
    name = urlsplit(route[uri]).netloc
    metadata = request(token, "https://storage.googleapis.com/storage/v1/b/" + quote(name, safe=""))
    project = request(token, "https://cloudresourcemanager.googleapis.com/v3/projects/" + route[owner])
    expect(project["name"] == "projects/" + metadata["projectNumber"], "Bucket owner mismatch")
    expect(metadata["location"].lower() == route["region"].lower(), "Bucket region mismatch")
    iam = metadata["iamConfiguration"]
    expect(iam["uniformBucketLevelAccess"]["enabled"] and iam["publicAccessPrevention"] == "enforced",
           "Expected private uniform bucket IAM")
    expect(not output or metadata.get("versioning", {}).get("enabled"), "Enable artifact bucket versioning")
    bucket_permissions(token, name, create=output)


def pinned_document(token, pin, expected):
    uri = urlsplit(pin)
    expect(uri.scheme == "gs" and uri.fragment.isdigit() and not uri.query and uri.path.endswith((".json", ".yaml", ".yml")),
           "Expected a generation-pinned JSON or YAML metadata document")
    url = "https://storage.googleapis.com/storage/v1/b/" + quote(uri.netloc, safe="")
    url += "/o/" + quote(uri.path[1:], safe="") + "?" + urlencode({
        "generation": uri.fragment, "ifGenerationMatch": uri.fragment, "alt": "media",
    })
    contents = request(token, url, raw=True)
    expect(hashlib.sha256(contents).hexdigest() == expected, "Pinned object digest mismatch")


def image_metadata(token, image):
    parsed = re.fullmatch(
        r"([a-z0-9-]+)-docker\.pkg\.dev/([a-z0-9-]+)/([a-z0-9-]+)/([A-Za-z0-9_./-]+@sha256:[0-9a-f]{64})",
        image,
    )
    expect(parsed, "Expected an immutable Artifact Registry Docker image")
    region, project, repository, path = parsed.groups()
    base = f"https://artifactregistry.googleapis.com/v1/projects/{project}/locations/{region}/repositories/"
    result = request(token, f"{base}{repository}/dockerImages/" + quote(path, safe=""))
    expect(result["uri"] == image, "Image digest or repository differs")


def vertex_image_readers(*, token: str, execution_project: str, registry: dict) -> None:
    """Check explicit, unconditional cross-project reader grants as an operator."""
    for part in (execution_project, registry["region"], registry["project"], registry["images"]):
        expect(re.fullmatch(r"[a-z0-9][a-z0-9_-]*", part), "Invalid project or repository")
    project = request(token, f"https://cloudresourcemanager.googleapis.com/v3/projects/{execution_project}?fields=name")
    number = project["name"].removeprefix("projects/")
    expect(number.isdecimal(), "Cannot resolve execution project number")
    resource = f'projects/{registry["project"]}/locations/{registry["region"]}/repositories/{registry["images"]}'
    bindings = request(
        token, f"https://artifactregistry.googleapis.com/v1/{resource}:getIamPolicy?options.requestedPolicyVersion=3"
    ).get("bindings", [])
    members = {m for b in bindings if not b.get("condition") and b.get("role") == "roles/artifactregistry.reader"
               for m in b.get("members", [])}
    for agent in ("aiplatform", "aiplatform-cc"):
        identity = f"service-{number}@gcp-sa-{agent}.iam.gserviceaccount.com"
        expect(f"serviceAccount:{identity}" in members,
               f"No direct reader for {identity}. Check alternate grants or add a repository reader.")


def registry_grants(token: str, plan: dict) -> None:
    registry = plan["registry"]
    projects = {route["project"] for route in plan["resources"].values()}
    for project in sorted(projects - {registry["project"]}):
        checked(f"Vertex image readers / {project}", lambda: vertex_image_readers(
            token=token, execution_project=project, registry=registry))


def notification_channel(token, channel):
    # Exclude delivery targets, credentials, labels and descriptions at source.
    expect(re.fullmatch(r"projects/[a-z][a-z0-9-]+/notificationChannels/[1-9][0-9]*", channel),
           "Invalid notification channel resource")
    metadata = request(token, f"https://monitoring.googleapis.com/v3/{channel}?fields=enabled,verificationStatus")
    expect(metadata.get("enabled") is True, "Notification channel is disabled")
    expect(metadata.get("verificationStatus") != "UNVERIFIED", "Notification channel needs verification")


def alert_policy(token, signal, expected):
    project = quote(expected["project"], safe="")
    query = urlencode({
        "filter": "display_name = " + json.dumps(expected["display"]),
        "pageSize": 2,
        "fields": "alertPolicies(displayName,enabled,validity,severity,notificationChannels,conditions,alertStrategy),nextPageToken",
    })
    response = request(token, f"https://monitoring.googleapis.com/v3/projects/{project}/alertPolicies?{query}")
    matches = response.get("alertPolicies", [])
    expect(len(matches) == 1 and not response.get("nextPageToken"), "Missing or duplicate policy display name")
    policy = matches[0]
    expect(policy["displayName"] == expected["display"] and policy.get("enabled") is True and
           not policy.get("validity"), "Policy is disabled, invalid or misidentified")
    expect(policy.get("severity") == expected["severity"] and
           sorted(policy.get("notificationChannels", [])) == sorted(expected["channels"]),
           "Alert severity or notification channels differ")
    expect(len(policy.get("conditions", [])) == 1, "Expected one alert condition")
    condition = policy["conditions"][0]
    strategy = policy.get("alertStrategy", {})
    expect(strategy.get("autoClose") == "1800s", "Auto-close interval differs")
    if "threshold" not in expected:
        expect(condition.get("conditionMatchedLog", {}).get("filter") == expected["filter"],
               "Worker event filter differs")
        expect(strategy.get("notificationRateLimit", {}).get("period") == "300s",
               "Worker notification interval differs")
        return
    metric = condition.get("conditionThreshold", {})
    expect(metric.get("filter") == expected["filter"] and metric.get("comparison") == expected["comparison"] and
           metric.get("duration", "0s") == expected["duration"] and
           metric.get("thresholdValue", 0) == expected["threshold"], "Metric scope or threshold differs")
    expect(metric.get("aggregations") == [{
        "alignmentPeriod": expected["alignment"], "perSeriesAligner": "ALIGN_SUM",
        "crossSeriesReducer": "REDUCE_SUM",
    }] and metric.get("trigger", {"count": 1}) == {"count": 1}, "Aggregation or trigger differs")
    if signal == "worker_health":
        expect(metric.get("evaluationMissingData") == "EVALUATION_MISSING_DATA_ACTIVE",
               "Worker probe silence would be ignored")


def monitoring(token, alerts):
    for index, channel in enumerate(sorted({c for alert in alerts.values() for c in alert["channels"]})):
        checked(f"monitoring channel {index + 1}", lambda: notification_channel(token, channel))
    for signal, alert in alerts.items():
        checked("monitoring " + signal, lambda: alert_policy(token, signal, alert))


def operator_references(token, plan):
    registry_grants(token, plan)
    monitoring(token, plan.get("monitoring", {}))
    images = {pipeline[key] for pipeline in plan["templates"] for key in ("trainImage", "renderImage")
              if pipeline.get(key)}
    for image in sorted(images):
        checked("registered image " + image.rsplit("/", 1)[-1].split("@")[0],
                lambda: image_metadata(token, image))
    for network in sorted({r["network"] for r in plan["resources"].values() if r.get("network")}):
        checked("network " + network.rsplit("/", 1)[-1],
                lambda: request(token, "https://compute.googleapis.com/compute/v1/" + network))
    for key in plan.get("encryptionKeys", []):
        checked("encryption key " + key.rsplit("/", 1)[-1], lambda: expect(
            request(token, "https://cloudkms.googleapis.com/v1/" + key)["primary"]["state"] == "ENABLED",
            "Configured primary key is not enabled"))


def check_app(token, plan, role):
    checked(role + " Firestore", lambda: database(token, plan["store"], plan["databaseRegion"]))
    checked(role + " BigQuery", lambda: catalog(token, plan["store"], role == "worker"))
    for route_id, route in plan["resources"].items():
        prefix = role + " / " + route_id + " / "
        submitter = checked(prefix + "submitter impersonation", lambda: impersonate(token, route["submitter"]))
        if submitter:
            checked(prefix + "runner delegation", lambda: test(submitter,
                "https://iam.googleapis.com/v1/projects/-/serviceAccounts/" + quote(route["runner"]), ["iam.serviceAccounts.actAs"]))
            checked(prefix + "Vertex job access", lambda: test(submitter,
                "https://cloudresourcemanager.googleapis.com/v1/projects/" + route["project"],
                ["aiplatform.pipelineJobs.create", "aiplatform.pipelineJobs.get", "aiplatform.pipelineJobs.cancel"]))
            if re.fullmatch(r"[a-z0-9-]+", route["region"]):
                checked(prefix + "metadata store", lambda: request(submitter,
                    f"https://{route['region']}-aiplatform.googleapis.com/v1/" + route["metadataStore"]))
        evaluator = checked(prefix + "evaluator impersonation", lambda: impersonate(token, route["evaluator"]))
        if not evaluator:
            continue
        checked(prefix + "publication bucket", lambda: bucket(evaluator, route, False))
        checked(prefix + "artifact bucket", lambda: bucket(evaluator, route, True))
        for other_id, other in plan["resources"].items():
            if other["environment"] == route["environment"]:
                continue
            for key in ("artifactRoot", "dataRoot"):
                checked(prefix + "deny " + other_id + " " + key, lambda: bucket_permissions(
                    evaluator, urlsplit(other[key]).netloc, denied=True))
        for publication in plan["publications"]:
            if publication["inputManifest"].startswith(route["dataRoot"] + "/"):
                checked(prefix + "manifest " + publication["id"], lambda: pinned_document(
                    evaluator, publication["inputManifest"], publication["manifestSha256"]))
        pipelines = {b["pipeline"] for b in plan["bindings"] if b["route"] == route_id}
        for pipeline in plan["templates"]:
            if pipeline["id"] in pipelines and pipeline.get("templateUri"):
                checked(prefix + "template " + pipeline["id"], lambda: pinned_document(
                    evaluator, pipeline["templateUri"], pipeline["templateSha256"]))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plan", type=argparse.FileType())
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--as-current", choices=("api", "worker"),
                      help="Use only when the current ADC principal is the specified application account")
    mode.add_argument("--monitoring-only", action="store_true",
                      help="Check expected policies and channels with operator ADC, without impersonation or test messages")
    mode.add_argument("--image-grants-only", action="store_true",
                      help="Read the configured registry IAM policy for cross-project execution agents")
    args = parser.parse_args()
    plan = json.load(args.plan)
    if args.monitoring_only and not plan.get("monitoring"):
        sys.exit("No operational alerts selected. Supply existing Monitoring channel references and refresh verification_plan.")
    if os.environ.get("CLOUD_RUN_JOB"):
        import google.auth
        from google.auth.transport.requests import Request as AuthRequest
        credentials, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
        credentials.refresh(AuthRequest())
        token = credentials.token
    else:
        credentials = subprocess.run(["gcloud", "auth", "application-default", "print-access-token"],
                                     capture_output=True, text=True, timeout=30)
        if credentials.returncode:
            sys.exit("Access blocked. Configure operator ADC in the gcloud CLI.")
        token = credentials.stdout.strip()
    if args.image_grants_only:
        registry_grants(token, plan)
    elif args.monitoring_only:
        monitoring(token, plan["monitoring"])
    elif args.as_current:
        check_app(token, plan, args.as_current)
    else:
        operator_references(token, plan)
        for role in ("api", "worker"):
            app = checked(role + " identity", lambda: impersonate(token, plan["accounts"][role]["email"]))
            if app:
                check_app(app, plan, role)
    failed = sum(check["status"] == "failed" for check in checks)
    print(json.dumps({
        "checks": checks, "failed": failed,
        "notChecked": [
            "Monitoring time-series visibility, incident creation and notification delivery",
            "Runtime training and image pull permissions, including conditional IAM on specific objects",
            "Actual Firestore writes, BigQuery streaming ingestion, Vertex execution, quotas and CMEK key use",
        ],
    }, indent=2))
    return int(failed > 0)


if __name__ == "__main__":
    sys.exit(main())
