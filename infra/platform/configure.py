# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["kfp==2.14.6"]
# ///
"""Apply the BigQuery schema and publish the Vertex template to one provisioned environment."""

import argparse
import hashlib
import json
import os
import subprocess
import tempfile
from pathlib import Path

from google.oauth2.credentials import Credentials
from kfp.registry import RegistryClient
from requests import HTTPError

ROOT = Path(__file__).resolve().parents[2]


def apply_schema(*, project: str, region: str, dataset: str) -> None:
    sql = (ROOT / "bigquery/schema.sql").read_bytes()
    command = [
        "bq",
        "--quiet",
        f"--project_id={project}",
        f"--location={region}",
        f"--dataset_id={project}:{dataset}",
        "query",
        "--use_legacy_sql=false",
        "--maximum_bytes_billed=10485760",
    ]
    for flags in (["--dry_run"], []):
        subprocess.run([*command, *flags], input=sql, check=True)


def publish_template(*, host: str, credentials: Credentials, template: Path) -> str:
    client = RegistryClient(host=host, auth=credentials)
    package = "model-lifecycle-smoke"
    contents = template.read_bytes()
    tag = "build-" + hashlib.sha256(contents).hexdigest()
    try:
        registered = client.get_tag(package_name=package, tag=tag)
        version = registered["version"].rsplit("/", 1)[-1]
    except HTTPError as error:
        if error.response.status_code != 404:
            raise
        uploaded, version = client.upload_pipeline(file_name=str(template), tags=[tag])
        if uploaded != package:
            raise ValueError(f"Expected {package}, registry returned {uploaded}")
    downloaded = template.with_name("downloaded.yaml")
    client.download_pipeline(
        package_name=package, version=version, file_name=str(downloaded)
    )
    if downloaded.read_bytes() != contents:
        raise ValueError(
            f"Registry content differs from the compiled template in {host}"
        )
    return f"{host}/{package}/{version}"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("environment", choices=["dev", "qa", "prod"])
    stage = parser.parse_args().environment
    config = json.loads(
        subprocess.check_output(
            [
                "terraform",
                f"-chdir={ROOT / 'infra/platform'}",
                "output",
                "-json",
                "environment",
            ],
            env={**os.environ, "TF_WORKSPACE": stage},
        )
    )
    project, region = config["project_id"], config["region"]
    apply_schema(project=project, region=region, dataset=config["dataset_id"])
    token = subprocess.check_output(
        ["gcloud", "auth", "print-access-token"], text=True
    ).strip()
    credentials = Credentials(token=token, quota_project_id=project)
    with tempfile.TemporaryDirectory() as scratch:
        template = Path(scratch) / "pipeline.yaml"
        subprocess.run(
            [
                "uv",
                "run",
                str(ROOT / "vertex/compile_smoke.py"),
                "--environment-template",
                str(template),
            ],
            check=True,
        )
        host = f"https://{region}-kfp.pkg.dev/{project}/{config['template_repository']}"
        uri = publish_template(host=host, credentials=credentials, template=template)
    (ROOT / f"infra/platform/template-{stage}.json").write_text(
        json.dumps({"pipeline_template": uri}, indent=2) + "\n"
    )
    print(
        json.dumps(
            {"environment": stage, "pipeline_template": uri},
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
