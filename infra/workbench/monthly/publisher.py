"""Stage the test-only Dev publisher in Cloud Build or run a previously built digest in a one-off GCP job."""
import argparse
import json
from pathlib import Path
import re
import shutil
import subprocess
import time
from tempfile import TemporaryDirectory
from uuid import uuid4

HERE = Path(__file__).resolve().parent
config = json.loads((HERE.parent / "central.tfvars.json").read_text())
route = config["routes"]["test-dev"]
app, registry = config["application"], config["registry"]
project, region = app["project"], app["region"]
image = f"{registry['region']}-docker.pkg.dev/{registry['project']}/{registry['images']}/synthetic-encounters"


def stage(root):
    for name in ("cohort.py", "monthly_encounters.py", "feed_monitoring.py"):
        shutil.copyfile(HERE.parents[2] / "data" / name, root / name)
    for name in ("publish.py", "Dockerfile"):
        shutil.copyfile(HERE / name, root / name)
    target = {"environment": route["environment"], "bucket": route["data_bucket"],
              "prefix": route.get("data_prefix", "approved"), "synthetic": route["create_synthetic_data_bucket"]}
    (root / "destination.json").write_text(json.dumps(target))
    for path in root.iterdir():
        path.chmod(0o644)


def receipt(name, through):
    """Pull only the fixed publication record. Cloud Logging may trail job completion."""
    if not re.fullmatch(re.escape(config["name"]) + r"-monthly-[0-9a-f]{10}", name or ""):
        raise ValueError("Supply the synthetic monthly job name printed by the publisher.")
    query = (f'resource.type="cloud_run_job" AND resource.labels.job_name="{name}" '
             f'AND resource.labels.location="{region}" AND jsonPayload.published=true')
    for delay in (0, 2, 4, 8, 12, 20):
        if delay:
            time.sleep(delay)
        logs = json.loads(subprocess.check_output([
            "gcloud", "logging", "read", query, "--project", project, "--freshness=7d",
            "--limit=2", "--format=json", "--quiet",
        ], timeout=20, text=True))
        if not logs:
            continue
        rows = [entry["jsonPayload"] for entry in logs]
        payload = rows[0]
        year, month = map(int, through.split("-"))
        if (any(row != payload for row in rows) or payload.get("file") != f"through-{through}.json"
                or payload.get("published") is not True or payload.get("feeds") != 5
                or payload.get("months") != 12 * (year - 2025) + month - 11
                or not 0 < payload.get("size", 0) <= 512 * 1024
                or not re.fullmatch(r"[1-9]\d{0,19}", payload.get("generation", ""))
                or not re.fullmatch(r"[0-9a-f]{64}", payload.get("sha256", ""))):
            raise ValueError("Unexpected publication record. Check the pinned image and delivery.")
        print(json.dumps({k: payload[k] for k in ("file", "months", "feeds", "generation", "size", "sha256")}))
        return
    raise RuntimeError(f"Receipt pending. Retry the receipt command with --job {name} --through {through}.")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action", choices=["check", "build", "publish", "receipt"])
    p.add_argument("--job")
    p.add_argument("--digest")
    p.add_argument("--through", default="2026-11")
    args = p.parse_args()
    if not (config["create_test_publisher"] and route["create_synthetic_data_bucket"] and
            route["environment"] == "dev" and route["data_project"] == "ml-lifecycle-dev"):
        p.error("This command is restricted to the configured test-only Dev route.")
    if args.action in ("build", "check"):
        with TemporaryDirectory() as directory:
            stage(Path(directory))
            if args.action == "check":
                print("Checked source staging for", image, "without generating rows or submitting a job.")
                return
            builder = f"{config['name']}-builder@{project}.iam.gserviceaccount.com"
            subprocess.run([
                "gcloud", "builds", "submit", directory, "--project", project, "--region", region,
                "--service-account", f"projects/{project}/serviceAccounts/{builder}",
                "--gcs-source-staging-dir", f"gs://{app['build_bucket']}/source",
                "--config", HERE / "build.yaml", "--substitutions", f"_IMAGE={image}",
                "--format=value(results.images[0].digest)",
            ], check=True)
        return
    if not re.fullmatch(r"202[5-9]-(0[1-9]|1[0-2])", args.through) or args.through < "2025-12":
        p.error("Supply the last delivery as YYYY-MM in the supported synthetic range.")
    if args.action == "receipt":
        return receipt(args.job, args.through)
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", args.digest or ""):
        p.error("Provide a pinned publisher digest.")
    name = config["name"] + "-monthly-" + uuid4().hex[:10]
    flags = ["--project", project, "--region", region, "--quiet"]
    publisher = f"{config['name']}-publisher@{project}.iam.gserviceaccount.com"
    print(name, flush=True)
    subprocess.run(["gcloud", "run", "jobs", "create", name, *flags, "--image", image + "@" + args.digest,
                    "--args=--publish,--through," + args.through, "--service-account", publisher,
                    "--cpu", "2", "--memory", "2Gi", "--task-timeout", "300s", "--max-retries", "0"], check=True)
    try:
        subprocess.run(["gcloud", "run", "jobs", "execute", name, *flags, "--wait"], check=True)
        receipt(name, args.through)
    finally:
        subprocess.run(["gcloud", "run", "jobs", "delete", name, *flags], check=True)


if __name__ == "__main__":
    main()
