"""Prepare an explicitly synthetic test installation in the authorized Dev execution project."""
import argparse
import json
import subprocess
import tempfile
from pathlib import Path

from materialize import EXAMPLE, materialize, require

here = Path(__file__).resolve().parent
config = json.loads((here / "central.tfvars.json").read_text())
registry = config["registry"]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("build")
parser.add_argument("generation", help="GCS generation of the synthetic publication receipt")
parser.add_argument("--qa-generation")
parser.add_argument("--prod-generation")
args = parser.parse_args()
require(args.generation.isdecimal(), "The publication receipt needs its exact generation")
build = json.loads(subprocess.check_output([
    "gcloud", "builds", "describe", args.build, "--project", registry["project"],
    "--region", registry["region"], "--format=json",
]))
require(build["status"] == "SUCCESS" and build["id"] == args.build, "Use a successful build")
layout = json.loads(EXAMPLE.read_text())
pin = layout["pipelines"][0]["commit"]
images = {"commit": pin}
prefix = f"{registry['region']}-docker.pkg.dev/{registry['project']}/{registry['images']}/"
for result in build["results"]["images"]:
    image, tag = result["name"].rsplit(":", 1)
    require(image.startswith(prefix) and tag == args.build, "Wrong release or registry")
    require(any(image + ":" + tag in step.get("args", []) and "GIT_COMMIT=" + pin in step["args"]
                for step in build["steps"]), "Image source does not match the pinned revision")
    images[image.removeprefix(prefix)] = image + "@" + result["digest"]
generations = {"dev": args.generation}
if args.qa_generation:
    generations["qa"] = args.qa_generation
if args.prod_generation:
    require(args.qa_generation, "Include the synthetic QA publication before the Prod exercise")
    generations["prod"] = args.prod_generation
layout["datasets"] = [row for row in layout["datasets"] if row["environment"] in generations]
ids = {d["id"]: d["environment"] for d in layout["datasets"]}
layout["bindings"] = [dict(row, route="test-" + ids[row["dataset"]]) for row in layout["bindings"]
                      if row["dataset"] in ids]
for model in layout["models"]:
    model["name"] += " (synthetic)"
    model["purpose"] = "Synthetic training and workbench verification only."
for binding in layout["bindings"]:
    # This synthetic qualification installation exercises all three stages with a
    # single test operator. Never apply this policy to an attached installation.
    binding["policy"].update(approvals=[], separateDuties=False)
    if binding["model"] in {"admission", "state"}:
        binding["allowOverrides"].append("operatingRule")
with tempfile.TemporaryDirectory() as folder:
    for environment, generation in generations.items():
        route_id = "test-" + environment
        route = config["routes"][route_id]
        require(route["create_synthetic_data_bucket"] and route["environment"] == environment
                and route["project"] == route["data_project"] == "ml-lifecycle-dev"
                and route["cost_center"] == "synthetic", "Only isolated test routes are supported")
        require(generation.isdecimal() and not generation.startswith("0"), "Supply exact publication generations")
        root = f"gs://{route['data_bucket']}/{route.get('data_prefix', 'approved')}/synthetic/{environment}"
        uri = f"{root}/publication.json#{generation}"
        receipt = subprocess.check_output(["gcloud", "storage", "cat", uri, "--project", route["data_project"]])
        require(all(d["owner"] == "Synthetic test publisher" and d["inputManifest"].startswith(root + "/")
                    and d["environment"] == environment and d["sensitivity"] == "synthetic"
                    and d["dataProject"] == route["data_project"] for d in json.loads(receipt)["datasets"].values()),
                "Verify the synthetic publication owner, environment and storage location")
        (Path(folder) / f"{route_id}.json").write_bytes(receipt)
    result = materialize(layout, images, Path(folder))
    for model in layout["models"]:
        datasets = [d for d in result["datasets"] if d["model"] == model["id"]]
        require(len(datasets) == len({d["fingerprint"] for d in datasets}) == len(generations),
                "Expected an independent synthetic population per destination")
    print(json.dumps(result, indent=2))
