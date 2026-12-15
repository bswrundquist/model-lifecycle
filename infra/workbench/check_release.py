"""Read the installed central deployment. No secret payload or model data is accessed."""

import json
import re
import subprocess
import sys
from pathlib import Path
from time import gmtime, strftime
from urllib.error import HTTPError

from verify import expect, request

HERE = Path(__file__).resolve().parent


def check_workload(role, resource, app, store):
    """Check observed allocation, not just the requested template."""
    expect(
        resource.get("terminalCondition", {}).get("state") == "CONDITION_SUCCEEDED",
        "Cloud Run has not reported success",
    )
    expect(
        not resource.get("reconciling")
        and resource.get("generation")
        and resource["generation"] == resource.get("observedGeneration"),
        "Cloud Run is still reconciling this generation",
    )
    revision = resource.get("latestReadyRevision")
    expect(revision and revision == resource.get("latestCreatedRevision"), "Latest revision is not ready")
    revision = revision.split("/")[-1]
    allocation = resource.get("trafficStatuses" if role == "api" else "instanceSplitStatuses", [])
    active = [r for r in allocation if r.get("percent", 0) > 0]
    expect(
        len(active) == 1
        and active[0]["percent"] == 100
        and active[0].get("revision", "").split("/")[-1] == revision,
        "Expected complete allocation to the ready revision",
    )
    template = resource["template"]
    account = app[role + "_account"] + "@" + app["project"] + ".iam.gserviceaccount.com"
    expect(template.get("serviceAccount") == account, "Unexpected runtime service account")
    (container,) = template["containers"]
    expect(container.get("args") == ["npm", "run", "wb:" + role], "Unexpected process")
    expect(container["image"] == app["image"], "Image differs from the reviewed digest")
    env = {e["name"]: e.get("value") for e in container["env"]}
    expect(env.get("WB_MODE") == "cloud" and store.get("kind") == "cloud", "Expected cloud mode")
    expect(json.loads(env["WB_STORE"]) == store, "Operational store or catalog differs from Terraform")
    expect(
        env.get("WB_AUTH_FILE") == "/etc/workbench/auth.json"
        and any(
            m["name"] == "policy" and m["mountPath"] == "/etc/workbench"
            for m in container.get("volumeMounts", [])
        ),
        "Authorization policy is not mounted",
    )
    (policy,) = [v["secret"] for v in template["volumes"] if v["name"] == "policy"]
    expect(
        policy["secret"] in (app["auth_secret"], f"projects/{app['project']}/secrets/{app['auth_secret']}")
        and any(i["path"] == "auth.json" and i["version"] == app["auth_version"] for i in policy["items"]),
        "Authorization policy reference differs from the approved version",
    )
    result = {"revision": revision, "account": account, "allocation": 100}
    if role == "api":
        expect(
            resource.get("iapEnabled") is True and not resource.get("invokerIamDisabled"),
            "Expected IAP and Cloud Run invoker checks",
        )
        result["iap"] = True
    else:
        count = resource["scaling"].get("manualInstanceCount")
        expect(count == app.get("worker_count", 1) and count > 0, "Unexpected worker count")
        result["instances"] = count
    return result


def main():
    base = json.loads((HERE / "central.tfvars.json").read_text())
    app = json.loads((HERE / "service.tfvars.json").read_text())["application"]
    expect(
        all(app[k] == base["application"][k] for k in ("project", "region", "api_account", "worker_account"))
        and app.get("iap")
        and app["api_account"] != app["worker_account"],
        "Review the central installation and service override together",
    )
    expect(
        re.fullmatch(r"[a-z0-9.-]+[.]pkg[.]dev/[A-Za-z0-9_./-]+@sha256:[a-f0-9]{64}", app["image"])
        and re.fullmatch(r"[1-9]\d*", app["auth_version"]),
        "Pin the service image digest and a numerical policy version",
    )
    store = json.loads(
        subprocess.check_output(["terraform", "output", "-json", "store"], cwd=HERE, timeout=60)
    )
    catalog = base["catalog"]
    for key, field in (
        ("project", "coordination_project"),
        ("database", "database"),
        ("dataset", "dataset"),
        ("catalogProject", "project"),
        ("queryProject", "query_project"),
        ("location", "location"),
    ):
        expect(store[key] == catalog[field], "Unexpected Terraform store. Check the selected workspace.")
    project, region = app["project"], app["region"]
    token = subprocess.check_output(["gcloud", "auth", "print-access-token"], text=True, timeout=30).strip()
    root = f"https://run.googleapis.com/v2/projects/{project}/locations/{region}"
    report = {
        "schemaVersion": 1,
        "project": project,
        "region": region,
        "image": app["image"],
        "policyVersion": app["auth_version"],
        "firestore": store["project"] + "/" + store["database"],
        "catalog": store["catalogProject"] + "." + store["dataset"],
        "queryProject": store["queryProject"],
    }
    for role, collection in (("api", "services"), ("worker", "workerPools")):
        name = base["name"] + "-" + role
        resource = request(token, f"{root}/{collection}/{name}")
        try:
            report[role] = check_workload(role, resource, app, store)
        except ValueError as error:
            raise ValueError(f"{name} · {error}") from None
    report["checkedAt"] = strftime("%Y-%m-%dT%H:%M:%SZ", gmtime())
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    try:
        main()
    except HTTPError as error:
        sys.exit(f"Cloud Run metadata request failed (HTTP {error.code}). Check project access.")
    except FileNotFoundError:
        sys.exit("Install gcloud and Terraform and configure the private service override first.")
    except ValueError as error:
        sys.exit(str(error))
    except (OSError, subprocess.SubprocessError, KeyError, TypeError, AttributeError) as error:
        sys.exit(
            f"Release inspection failed ({type(error).__name__}). Check the CLI session and Terraform workspace."
        )
