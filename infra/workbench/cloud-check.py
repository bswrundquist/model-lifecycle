"""Run bounded checks as the actual service identities using one-off Cloud Run jobs."""
import argparse
import json
import re
import subprocess
from pathlib import Path
from uuid import uuid4

here = Path(__file__).resolve().parent
config = json.loads((here / "central.tfvars.json").read_text())
app, registry = config["application"], config["registry"]
project, region = app["project"], app["region"]
flags = ["--region", region, "--project", project, "--quiet"]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("action", choices=["api", "worker", "publish"])
parser.add_argument("--image", required=True)
parser.add_argument("--route", help="Isolated test route for publish (default test-dev)")
args = parser.parse_args()
if args.route and args.action != "publish":
    parser.error("--route applies only to publish")
image = f"{registry['region']}-docker.pkg.dev/{registry['project']}/{registry['images']}/workbench"
if not re.fullmatch(re.escape(image) + r"@sha256:[a-f0-9]{64}", args.image):
    parser.error("Supply the immutable reviewed workbench image from the configured registry")
name = f"{config['name']}-check-{args.action}-{uuid4().hex[:8]}"
command = "/opt/healthpipe/.venv/bin/python"
if args.action == "publish":
    key = args.route or "test-dev"
    route = config["routes"].get(key, {})
    environment = route.get("environment", "")
    if not (config["create_test_publisher"] and route.get("create_synthetic_data_bucket")
            and environment in {"dev", "qa", "prod"} and key == "test-" + environment
            and route["data_project"] == route["project"] == "ml-lifecycle-dev"
            and route["data_bucket"] == f"ml-lifecycle-dev-wb-{'' if environment == 'dev' else environment + '-'}synthetic"):
        parser.error("Only isolated synthetic routes in the designated test project may be populated")
    account = config["name"] + "-publisher"
    destination = f"gs://{route['data_bucket']}/{route.get('data_prefix', 'approved')}"
    # Keep the receipt in the GCS publication boundary. The job never prints rows.
    code = """
import hashlib, json, subprocess, sys
from pathlib import Path
sys.path.insert(0, "workbench/runtime")
from pins import publish
result = subprocess.check_output([sys.executable, "workbench/runtime/publish_synthetic.py", *sys.argv[1:]])
data = json.loads(result)
environment = sys.argv[2]
if not data["ok"] or not all(d["environment"] == environment and d["sensitivity"] == "synthetic"
                             for d in data["datasets"].values()):
    raise ValueError("Unexpected publication")
uri = sys.argv[-1] + "/synthetic/" + environment + "/publication.json"
pin = publish(Path("/tmp"), uri, result)
print(json.dumps({"publication": pin, "environment": environment, "sha256": hashlib.sha256(result).hexdigest()}))
"""
    argv = ["-c", code, "--environment", environment, "--data-project", route["data_project"], "--destination", destination]
else:
    account = app[args.action + "_account"]
    plan = json.loads(subprocess.check_output(["terraform", "output", "-json", "verification_plan"], cwd=here))
    if plan["accounts"][args.action]["email"] != f"{account}@{project}.iam.gserviceaccount.com":
        parser.error("Unexpected Terraform target")
    code = """
import json, subprocess, sys
check = subprocess.run([sys.executable, "infra/workbench/verify.py", "-", "--as-current", sys.argv[1]],
                       input=sys.argv[2], text=True, stdout=subprocess.PIPE)
print(json.dumps(json.loads(check.stdout), separators=(",",":")), flush=True)
sys.exit(check.returncode)
"""
    argv = ["-c", code, args.action, json.dumps(plan, separators=(",", ":"))]
if any("~!~" in value for value in argv):
    parser.error("Unexpected argument delimiter")
print(name, flush=True)
subprocess.run(["gcloud", "run", "jobs", "create", name, *flags, "--image", args.image,
                "--command", command, "--args", "^~!~^" + "~!~".join(argv),
                "--service-account", f"{account}@{project}.iam.gserviceaccount.com",
                "--cpu", "2", "--memory", "4Gi", "--task-timeout", "300s", "--max-retries", "0"], check=True)
try:
    result = subprocess.run(["gcloud", "run", "jobs", "execute", name, *flags, "--wait"], check=False)
    subprocess.run(["gcloud", "logging", "read", f'resource.type="cloud_run_job" AND resource.labels.job_name="{name}"',
                    "--project", project, "--freshness=30m", "--limit=15", "--format=value(textPayload,jsonPayload)"], check=True)
    result.check_returncode()
finally:
    subprocess.run(["gcloud", "run", "jobs", "delete", name, *flags], check=True)
