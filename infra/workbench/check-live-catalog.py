"""Verify coordination and projection in fresh, disposable GCP resources.

The CLI requires an explicit test project. The only deletion targets come from
the local generator and successful resource creation in this process.
"""
import argparse
import json
import os
from pathlib import Path
import re
import secrets
import subprocess

ROOT = Path(__file__).resolve().parents[2]


def call(args, *, stdin=None, env=None):
    result = subprocess.run(
        args, cwd=ROOT, env=env, input=stdin, text=True, capture_output=True,
        timeout=900, check=False,
    )
    if result.returncode:
        message = (result.stderr or result.stdout).strip().splitlines()
        raise RuntimeError(f"{args[0]} failed ({result.returncode}): " + " ".join(message[:3])[:330])
    return result.stdout.strip()


def verify(project, region):
    if not re.fullmatch(r"[a-z][a-z0-9-]{4,28}[a-z0-9]", project):
        raise ValueError("Supply a GCP project ID")
    if not re.fullmatch(r"[a-z]+-[a-z]+[0-9]+", region):
        raise ValueError("Supply a supported regional Firestore and BigQuery location")
    if any(os.getenv(key) for key in ["FIRESTORE_EMULATOR_HOST", "BIGQUERY_EMULATOR_HOST"]):
        raise ValueError("This check requires live Google Cloud services")
    suffix = secrets.token_hex(9)
    database = "wb-check-" + suffix
    dataset = "wb_check_" + suffix
    target = f"{project}:{dataset}"
    owner = f"{project}/{database}:{project}.{dataset}"
    bq = ["bq", "--quiet", "--project_id="+project, "--location="+region]
    fire = ["gcloud", "firestore", "databases"]
    options = ["--database="+database, "--project="+project, "--quiet"]
    store = dict(kind="cloud", project=project, queryProject=project, database=database,
                 catalogProject=project, dataset=dataset, location=region, maximumBytesBilled="1073741824")
    sql = call(["python3", "bigquery/workbench/schema.py", "--catalog", f"{project}.{dataset}"])
    print("Checking", owner, flush=True)
    call(bq + ["mk", "--dataset", "--default_table_expiration=86400", target])
    try:
        query = bq + ["query", "--use_legacy_sql=false", "--maximum_bytes_billed=1073741824"]
        call(query + ["--dry_run"], stdin=sql)
        call(query, stdin=sql)
        print("Created isolated catalog", target, flush=True)
        creation = json.loads(call(fire + ["create", *options, "--location="+region,
                                            "--type=firestore-native", "--format=json"]))
        desc = creation.get("response", creation)
        if not desc.get("uid"):
            desc = json.loads(call(fire + ["describe", *options, "--format=json"]))
        try:
            if not desc["name"].endswith("/databases/"+database) or not desc.get("uid"):
                raise ValueError("Unexpected Firestore identity")
            print("Created isolated Firestore", database, flush=True)
            report = call(["node", "--import", "tsx", "server/catalog/live.ts"],
                          env={**os.environ, "WB_STORE": json.dumps(store), "WB_CATALOG_TEST_TARGET": owner})
            print("Verified synthetic projection, competing revisions, overlapping grants and quarantine", flush=True)
        finally:
            # Firestore's ETag can rotate while the UID and metadata stay constant.
            # Re-read once at deletion and require the original immutable identity.
            current = json.loads(call(fire + ["describe", *options, "--format=json"]))
            keys = ("uid", "name", "createTime", "updateTime", "type", "locationId")
            if (not current["name"].endswith("/databases/"+database) or
                    not all(current.get(k) and current[k] == desc.get(k) for k in keys)):
                raise RuntimeError("Verify database identity before cleanup of " + database)
            call(fire + ["delete", *options, "--etag="+current["etag"]])
            print("Removed test database", database, flush=True)
    finally:
        call(bq + ["rm", "-r", "-f", "-d", target])
        print("Removed test dataset", target, flush=True)
    outcome = json.loads(report.splitlines()[-1])
    outcome.update(evidenceRetained=False, resourcesRemoved=True)
    print(json.dumps(outcome))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True)
    parser.add_argument("--region", default="us-central1")
    args = parser.parse_args()
    verify(args.project, args.region)
