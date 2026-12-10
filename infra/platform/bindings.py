"""Build the shared runtime registry from provisioned resources and verified publications."""

import argparse
import fcntl
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile

APP = Path(__file__).resolve().parents[2]
REGISTRY = APP / "infra/stage-bindings.json"
sys.path.insert(0, str(APP / "data"))
from recipe_scoring import scoring_spec_bytes


def read_json(path: Path) -> dict:
    document = json.loads(path.read_bytes())
    if not isinstance(document, dict):
        raise TypeError(f"Expected a JSON object in {path}.")
    return document


def validate_project_id(name: str) -> None:
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,62}", name) or name in {
        "projects",
        "families",
        "constructor",
    }:
        raise ValueError(f"Invalid or reserved model project ID: {name}")


def validate_pin(ref: dict, *, prefix: str) -> None:
    if (
        not isinstance(ref, dict)
        or not isinstance(ref.get("uri"), str)
        or not ref["uri"].startswith(prefix)
        or not re.fullmatch(r"[1-9][0-9]*", ref.get("generation") or "")
        or not re.fullmatch(r"[a-f0-9]{64}", ref.get("sha256") or "")
    ):
        raise ValueError(f"Expected a generation and SHA-256 pin under {prefix}.")


def project_publication(
    *, directory: Path, data_bucket: str, public: Path, previous: dict | None = None
) -> dict:
    """Check the immutable publication pair before assigning any managed jobs."""
    name = directory.name
    validate_project_id(name)
    receipt_path = directory / "registration.json"
    catalog = read_json(receipt_path)
    inputs = read_json(directory / "model-inputs.json")
    root = f"gs://{data_bucket}/{name}/"
    ds = catalog["snapshot"]
    checked = subprocess.run(
        ["node", "--import", "tsx", "server/checkPublication.ts"],
        cwd=APP,
        check=False,
        input=json.dumps(catalog),
        capture_output=True,
        text=True,
        timeout=30,
    )
    if checked.returncode:
        detail = checked.stderr.strip()
        if "ERR_MODULE_NOT_FOUND" in detail:
            raise ValueError(
                "Install the workspace dependencies with npm ci before checking a project."
            )
        raise ValueError(detail or "Invalid registration receipt.")
    assignment = next(
        (a for a in catalog["assignments"] if a["method"] == "patient_time"), None
    )
    target, days = ds["target"], ds["prediction_horizon_days"]
    if previous:
        if "target" in previous:
            expected = previous["target"], previous["horizon"]
        else:
            source = read_json(public / previous["url"].lstrip("/"))["snapshot"]
            expected = source["target"], source["prediction_horizon_days"]
        if (target, days) != expected:
            raise ValueError(
                "Use a different model project ID for a different outcome or horizon."
            )
    if (
        catalog["format"] != "model-lifecycle-gcs/v1"
        or ds["format"] != "model-lifecycle-dataset/v1"
        or ds["project"] != name
        or ds["root"] + "/" != root
        or ds["grain"] != ["patient_id", "prediction_date"]
        or not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_]*", target)
        or type(days) is not int
        or days < 1
        or inputs["format"] != "model-lifecycle-model-inputs/v1"
        or inputs["strategy"] != "patient_time"
        or inputs["dataset"] != catalog["dataset"]
        or inputs["target"] != target
        or inputs["features"] != ds["features"]
        or len(ds["features"]) != len(set(ds["features"]))
        or target in {*ds["grain"], "feature_cutoff_date", "label_available_date"}
        or ds["schema"]["patient_id"] != "String"
        or any(
            ds["schema"][field] != "Date"
            for field in (
                "prediction_date",
                "feature_cutoff_date",
                "label_available_date",
            )
        )
        or not re.fullmatch(
            r"(?:Boolean|U?Int(?:8|16|32|64)|Float(?:32|64))", ds["schema"][target]
        )
        or not isinstance(ds["batch"], list)
        or not assignment
        or assignment["manifest"] != inputs["assignment"]
        or inputs["audit"]["counts"] != assignment["audit"]["counts"]
    ):
        raise ValueError(
            f"Project, target, horizon or split contract differs in {directory}."
        )
    if any(
        not re.fullmatch(
            r"(?:U?Int(?:8|16|32|64)|Float(?:32|64))", ds["schema"][feature]
        )
        for feature in ds["features"]
    ):
        raise ValueError(
            f"Managed recipes require ordered numeric features for {name}."
        )
    if (
        catalog["dataset"]["uri"]
        != f"{root}datasets/{catalog['dataset']['sha256']}/manifest.json"
        or catalog["registration"]["uri"]
        != f"{root}registrations/{catalog['registration']['sha256']}.json"
        or inputs["manifest"]["uri"]
        != f"{root}model_input_manifests/{assignment['id']}.json"
        or inputs["assignment"]["uri"]
        != f"{root}assignments/{assignment['id']}/manifest.json"
        or not re.fullmatch("[0-9a-f]{64}", assignment["id"])
    ):
        raise ValueError(
            f"Unexpected registration, dataset, input or assignment path for {name}."
        )
    if catalog.get("patient_assignment"):
        validate_pin(
            catalog["patient_assignment"], prefix=root + "patient_assignments/"
        )
    for obj in ds["batch"]:
        if "uri" in obj:
            validate_pin(obj, prefix="gs://")
    totals = dict.fromkeys(("training", "validation", "held_out_evaluation"), 0)
    uris = set()
    for obj in inputs["objects"]:
        role = obj["split"]
        if role not in totals or type(obj["rows"]) is not int or obj["rows"] <= 0:
            raise ValueError(
                f"Invalid partition or row count in {name}'s model inputs."
            )
        validate_pin(
            obj,
            prefix=f"{root}model_inputs/assignment_version={assignment['id']}/split={role}/",
        )
        if obj["uri"] in uris:
            raise ValueError(f"Duplicate partition object in {name}'s model inputs.")
        uris.add(obj["uri"])
        totals[role] += obj["rows"]
    for role, rows in totals.items():
        counts = assignment["audit"]["counts"][role]
        if rows != counts["rows"] or not 0 < counts["positives"] < rows:
            raise ValueError(
                f"Check the published rows and both outcome classes for {name} {role}."
            )
    for document, key in ((catalog, "registration"), (inputs, "manifest"), (ds, None)):
        contents = {k: v for k, v in document.items() if k != key}
        ref = document[key] if key else catalog["dataset"]
        digest = hashlib.sha256(
            (
                json.dumps(contents, sort_keys=True, indent=2, allow_nan=False) + "\n"
            ).encode()
        ).hexdigest()
        if (
            ref["sha256"] != digest
            or not ref["uri"].startswith(root)
            or not re.fullmatch(r"[1-9][0-9]*", ref["generation"])
        ):
            raise ValueError(
                f"The {key or 'dataset'} pin differs from its published content or root."
            )
    return {
        "url": "/" + receipt_path.relative_to(public).as_posix(),
        "receipt": catalog["registration"],
        "input": inputs["manifest"],
        "dataset": inputs["dataset"],
        "assignment": inputs["assignment"],
        "target": target,
        "horizon": days,
        "scoringSpecs": {
            adapter: hashlib.sha256(scoring_spec_bytes(
                preprocessing={"columns": ds["features"], "operation": "select_numeric_features_in_order"},
                family=family,
            )).hexdigest()
            for adapter, family in (("centroid", "nearest-centroid"), ("probability", "random-forest"))
        },
    }


def revision(key: str, binding: dict) -> str:
    payload = {k: v for k, v in binding.items() if k != "revision"}
    return (
        key
        + "-"
        + hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()[:16]
    )


def write_registry(registry: Path, document: dict) -> None:
    with NamedTemporaryFile("w", dir=registry.parent, delete=False) as temp:
        json.dump(document, temp, indent=2)
        temp.write("\n")
        os.fchmod(
            temp.fileno(),
            (registry.stat().st_mode & 0o777) if registry.exists() else 0o644,
        )
        temp.flush()
        os.fsync(temp.fileno())
    os.replace(temp.name, registry)


def configure_project(
    *, registry: Path, public: Path, stage: str, project: str, apply: bool
) -> dict:
    validate_project_id(project)
    key = stage + "-standalone"
    directory = public / "datasets" / stage / "projects" / project

    def load() -> tuple[dict, dict, dict]:
        document = read_json(registry)
        binding = document["bindings"][key]
        publication = project_publication(
            directory=directory,
            data_bucket=binding["dataBucket"],
            public=public,
            previous=binding["horizons"].get(project),
        )
        return document, binding, publication

    if not apply:
        return load()[2]
    with (registry.parent / ".binding-write.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        document, binding, publication = load()
        if document["active"][stage] != key:
            raise ValueError(
                f"Select the standalone {stage} binding before assigning this publication."
            )
        previous = binding["horizons"].get(project)
        if previous != publication:
            document.setdefault("archive", {})[binding["revision"]] = binding
            updated = {
                **binding,
                "horizons": {**binding["horizons"], project: publication},
            }
            updated["revision"] = revision(key, updated)
            document["bindings"][key] = updated
            write_registry(registry, document)
        return {
            "project": project,
            "stage": stage,
            "revision": document["bindings"][key]["revision"],
        }


def onboard_project(
    *, registry: Path, public: Path, stage: str, project: str, registration: Path, model_inputs: Path
) -> dict:
    """Stage a project's two publication files, validate them, then apply them to the standalone binding.

    Existing different files are never overwritten. Files this call staged are removed again when the
    publication fails validation, so a failed attempt leaves the checkout as it was.
    """
    validate_project_id(project)
    directory = public / "datasets" / stage / "projects" / project
    sources = {"registration.json": registration, "model-inputs.json": model_inputs}
    staged: list[Path] = []
    for name, source in sources.items():
        content = source.read_bytes()
        json.loads(content)
        target = directory / name
        if target.exists():
            if target.read_bytes() != content:
                raise ValueError(f"{target} already exists with different content. Remove it or check it first.")
            continue
        staged.append(target)
    try:
        directory.mkdir(parents=True, exist_ok=True)
        for target in staged:
            target.write_bytes(sources[target.name].read_bytes())
        checked = configure_project(registry=registry, public=public, stage=stage, project=project, apply=False)
        applied = configure_project(registry=registry, public=public, stage=stage, project=project, apply=True)
    except BaseException:
        for target in staged:
            target.unlink(missing_ok=True)
        if directory.exists() and not any(directory.iterdir()):
            directory.rmdir()
        raise
    return {
        **applied,
        "staged": [str(target.relative_to(public.parent)) for target in staged],
        "target": checked["target"],
        "horizon": checked["horizon"],
        "next": [
            "Restart the dev server, or rebuild before preview, so it reads the updated registry.",
            f"Create the workspace project with ID {project}, target {checked['target']} and a {checked['horizon']}-day horizon.",
            "Register its receipt, select the Patient ID + time holdout, and open Train models.",
        ],
    }


def generate() -> None:
    topology = read_json(APP / "infra/environments.json")
    owners = json.loads(
        subprocess.check_output(
            [
                "terraform",
                f"-chdir={APP / 'infra/hierarchy'}",
                "output",
                "-json",
                "projects",
            ]
        )
    )
    old = read_json(REGISTRY) if REGISTRY.exists() else {}
    bindings = {}
    archive = old.get("archive", {})
    active = old.get("active", {})
    for stage, buckets in topology["environments"].items():
        config = json.loads(
            subprocess.check_output(
                [
                    "terraform",
                    f"-chdir={APP / 'infra/platform'}",
                    "output",
                    "-json",
                    "environment",
                ],
                env={**os.environ, "TF_WORKSPACE": stage},
            )
        )
        project, region = config["project_id"], config["region"]
        expected = {
            **owners[stage],
            "region": topology["region"],
            "dataset_id": topology["bigquery_dataset_base"],
            "data_bucket": f"{project}-data",
            "artifact_bucket": f"{project}-artifacts",
            "pipeline_root": f"gs://{project}-pipeline-runs/pipelines/"
            if stage == "dev"
            else f"gs://{project}-artifacts/pipelines/",
            "runner_email": f"ml-challenger-runner@{project}.iam.gserviceaccount.com",
            "evaluator_email": f"ml-model-evaluator@{project}.iam.gserviceaccount.com",
        }
        if any(config.get(key) != value for key, value in expected.items()):
            raise ValueError(
                f"Provisioned resources differ from the {stage} project or its resource layout."
            )
        publication = APP / f"infra/platform/template-{stage}.json"
        template = read_json(publication)["pipeline_template"]
        if not re.fullmatch(
            rf"https://{region}-kfp\.pkg\.dev/{project}/model-lifecycle/model-lifecycle-smoke/sha256:[0-9a-f]{{64}}",
            template,
        ):
            raise ValueError("Unrecognized registry template owner or digest.")
        historical = topology["project_id"]
        for layout in ("shared", "standalone"):
            key = stage + "-" + layout
            dedicated = layout == "standalone"
            owner = project if dedicated else historical
            bucket = (
                config["artifact_bucket"] if dedicated else buckets["artifact_bucket"]
            )
            horizons = {}
            for days in (30, 60, 90):
                suffix = "" if days == 30 else f"-{days}d"
                name = f"hospitalization-{days}d"
                folder = APP / "public/datasets"
                if dedicated:
                    folder = folder / stage
                elif stage != "dev":
                    folder = folder / f"shared-{stage}"
                receipt = folder / f"patient-observations{suffix}.json"
                inputs = (
                    folder / f"model-inputs{suffix}.json"
                    if dedicated or stage != "dev"
                    else APP / f"data/registered/model-inputs{suffix}.json"
                )
                if not receipt.exists() or not inputs.exists():
                    continue
                r, i = read_json(receipt), read_json(inputs)
                data_bucket = (
                    config["data_bucket"] if dedicated else buckets["data_bucket"]
                )
                if (
                    r["snapshot"]["root"] != f"gs://{data_bucket}/{name}"
                    or i["dataset"] != r["dataset"]
                    or r["snapshot"]["project"] != name
                    or r["snapshot"]["prediction_horizon_days"] != days
                    or r["snapshot"]["target"] != f"hospitalized_{days}d"
                    or i["target"] != r["snapshot"]["target"]
                    or i["features"] != r["snapshot"]["features"]
                    or not any(
                        a["method"] == "patient_time"
                        and a["manifest"] == i["assignment"]
                        for a in r["assignments"]
                    )
                ):
                    raise ValueError(f"Wrong input or receipt in {key}/{name}")
                horizons[name] = {
                    "receipt": r["registration"],
                    "url": "/" + str(receipt.relative_to(APP / "public")),
                    "input": i["manifest"],
                    "dataset": i["dataset"],
                    "assignment": i["assignment"],
                }
            if dedicated:
                for directory in sorted((folder / "projects").glob("*")):
                    if directory.is_dir():
                        horizons[directory.name] = project_publication(
                            directory=directory,
                            data_bucket=config["data_bucket"],
                            public=APP / "public",
                            previous=old.get("bindings", {})
                            .get(key, {})
                            .get("horizons", {})
                            .get(directory.name)
                            or horizons.get(directory.name),
                        )
            data = {
                "stage": stage,
                "project": owner,
                "number": str(
                    config["project_number"]
                    if dedicated
                    else topology["project_number"]
                ),
                "region": region,
                "dataset": config["dataset_id"]
                if dedicated
                else f"model_lifecycle_{stage}",
                "jobProject": owner,
                "dataBucket": config["data_bucket"]
                if dedicated
                else buckets["data_bucket"],
                "artifactBucket": bucket,
                "runner": config["runner_email"]
                if dedicated
                else f"ml-challenger-runner@{owner}.iam.gserviceaccount.com",
                "root": config["pipeline_root"] + "{model}/"
                if dedicated
                else f"gs://{bucket}/{{model}}/vertex/",
                "template": template
                if dedicated
                else "local:sha256:"
                + hashlib.sha256(
                    (APP / "vertex/model-lifecycle-smoke.yaml").read_bytes()
                ).hexdigest(),
                "horizons": horizons,
            }
            if dedicated:
                data["evaluator"] = config["evaluator_email"]
            data["revision"] = revision(key, data)
            previous = old.get("bindings", {}).get(key)
            if previous and previous["revision"] != data["revision"]:
                archive[previous["revision"]] = previous
            bindings[key] = data
        active.setdefault(stage, stage + "-shared")
        if active[stage] not in {stage + "-shared", stage + "-standalone"}:
            raise ValueError(f"The write selection belongs to another stage: {stage}")
    write_registry(
        REGISTRY,
        {"schema": 1, "active": active, "bindings": bindings, "archive": archive},
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group()
    action.add_argument(
        "--check-project", metavar="ID", help="Validate one project publication offline"
    )
    action.add_argument(
        "--apply-project",
        metavar="ID",
        help="Update one project in the local standalone binding",
    )
    action.add_argument(
        "--onboard",
        metavar="ID",
        help="Copy --registration and --model-inputs into place, check them and apply the project",
    )
    parser.add_argument("--registration", type=Path, help="Dataset registration receipt (with --onboard)")
    parser.add_argument("--model-inputs", type=Path, help="Model input manifest (with --onboard)")
    parser.add_argument("--stage", choices=["dev", "qa", "prod"], default="dev")
    args = parser.parse_args()
    if args.onboard:
        if not args.registration or not args.model_inputs:
            parser.error("--onboard needs --registration and --model-inputs")
        try:
            result = onboard_project(
                registry=REGISTRY,
                public=APP / "public",
                stage=args.stage,
                project=args.onboard,
                registration=args.registration,
                model_inputs=args.model_inputs,
            )
        except (OSError, ValueError, KeyError, TypeError, OverflowError, subprocess.TimeoutExpired) as error:
            parser.exit(1, f"Onboarding failed, nothing was changed: {error}\n")
        print(json.dumps(result, indent=2))
    elif args.check_project or args.apply_project:
        try:
            result = configure_project(
                registry=REGISTRY,
                public=APP / "public",
                stage=args.stage,
                project=args.check_project or args.apply_project,
                apply=bool(args.apply_project),
            )
        except (
            OSError,
            ValueError,
            KeyError,
            TypeError,
            OverflowError,
            subprocess.TimeoutExpired,
        ) as error:
            parser.exit(1, f"Publication validation failed: {error}\n")
        print(json.dumps(result, indent=2))
    else:
        with (REGISTRY.parent / ".binding-write.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            generate()
