"""Stage only application sources, then submit an image build to Cloud Build."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
INFRA = ROOT / "infra/workbench"
PIN = "76f37e5fb6725a35c55026b2843d281ff7ea704d"
FILES = """package.json package-lock.json tsconfig.json vite.config.ts .dockerignore
public/mark.svg infra/environments.json infra/hospitalization-auc-specs.json
infra/approved-comparisons.json infra/stage-bindings.json infra/dev/terraform.tfvars.json
infra/platform/template-dev.json infra/workbench/verify.py data/recipe_scoring.py data/registered/model-inputs.json
vertex/model-lifecycle-smoke.yaml workbench/legacy-requirements.txt workbench/check-container.sh"""
PATTERNS = """src/**/*.ts src/**/*.tsx src/**/*.css src/**/*.svg server/**/*.ts
tests/**/*.ts public/contracts/**/*.json public/datasets/**/*.json vertex/*.py
workbench/*.py workbench/runtime/*.py"""


def stage(directory, checkout):
    sources = {ROOT / path for path in FILES.split()}
    for pattern in PATTERNS.split():
        sources.update(ROOT.glob(pattern))
    for path in sorted(sources):
        if path.resolve() != path or not path.is_file():
            raise ValueError(f"Missing or symlinked source: {path.name}")
        destination = directory / path.relative_to(ROOT)
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, destination)
    # Supply the named pipeline stage inside the remote build. Never submit a
    # sibling working tree, credential files or Terraform workspace to the builder.
    if subprocess.check_output(["git", "-C", checkout, "rev-parse", "HEAD"], text=True).strip() != PIN:
        raise ValueError(f"Set --checkout to the approved Healthpipe commit {PIN}")
    subprocess.run(["git", "-C", checkout, "bundle", "create", directory / "source.bundle", "HEAD"], check=True)
    recipe = (ROOT / "Dockerfile").read_text()
    marker = "FROM node:24-bookworm-slim AS frontend"
    if recipe.count(marker) != 1:
        raise ValueError("Review the new application build stages before publishing")
    (directory / "Dockerfile").write_text(recipe.replace(
        marker, "FROM scratch AS pipeline\nCOPY source.bundle /source.bundle\n" + marker))
    with (directory / ".dockerignore").open("a") as stream:
        stream.write("\n!source.bundle\n")
    (directory / ".gcloudignore").write_text(".gcloudignore\n")
    # The temporary parent stays private. Files in its allowlisted archive must
    # be readable by the unprivileged Node account even with operator umask 077.
    for source in directory.rglob("*"):
        source.chmod(0o755 if source.is_dir() else 0o644)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", type=Path, default=ROOT.parent / "vertex-ai-pipelines")
    parser.add_argument("--check", action="store_true", help="Verify staging only, without submitting a build")
    parser.add_argument("--acceptance", choices=("all", "browser", "api"),
                        help="Build disposable synthetic test stages in GCP without publishing an image")
    args = parser.parse_args()
    config = json.loads((INFRA / "central.tfvars.json").read_text())
    app, registry = config["application"], config["registry"]
    project = app["project"]
    builder = f"{config['name']}-builder@{project}.iam.gserviceaccount.com"
    image = f"{registry['region']}-docker.pkg.dev/{registry['project']}/{registry['images']}/workbench"
    with tempfile.TemporaryDirectory() as tmp:
        stage(Path(tmp), args.checkout)
        build_config = INFRA / "cloudbuild.yaml"
        substitutions = f"_IMAGE={image},_PIN={PIN}"
        if args.acceptance:
            build_config = INFRA / "acceptance.yaml"
            # The test image contains only allowlisted files, never the app's
            # .git directory. Prove the graph and components match this commit.
            base = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
            graph = "vertex/model-lifecycle-smoke.yaml"
            for file in [Path(tmp) / graph, *(Path(tmp) / "vertex").glob("*.py")]:
                name = file.relative_to(tmp).as_posix()
                original = subprocess.check_output(["git", "show", f"{base}:{name}"], cwd=ROOT)
                if file.read_bytes() != original:
                    raise ValueError(f"Pin the matching legacy source revision before qualification: {name}")
            digest = hashlib.sha256((Path(tmp) / graph).read_bytes()).hexdigest()
            substitutions = f"_SUITE={args.acceptance},_PIN={PIN},_LEGACY={base},_GRAPH={digest}"
            with (Path(tmp) / "Dockerfile").open("a") as recipe:
                recipe.write((INFRA / "acceptance.Dockerfile").read_text())
        if args.check:
            print(f"Validated source staging for {image} with pipeline {PIN}. No upload.")
            return
        subprocess.run([
            "gcloud", "builds", "submit", tmp, "--project", project, "--region", app["region"],
            "--service-account", f"projects/{project}/serviceAccounts/{builder}",
            "--gcs-source-staging-dir", f"gs://{app['build_bucket']}/source",
            "--config", build_config, "--substitutions", substitutions,
            "--format=value(id,status)" if args.acceptance else "--format=value(results.images[0].digest)",
        ], check=True)


if __name__ == "__main__":
    main()
