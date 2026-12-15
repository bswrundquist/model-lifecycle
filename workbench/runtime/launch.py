"""Launch validated native Healthpipe studies without wrapping the producer's search."""

from __future__ import annotations

import json
import os
import sys
from contextlib import chdir
from pathlib import Path
from tempfile import TemporaryDirectory

from healthpipe.audit import validate_run_id
from pins import (
    ContractError,
    cloud,
    generation,
    publish,
    require,
    safe_path,
    sha,
    slug,
)
from templates import qualify


def train_local(checkout: Path, config: str, request: dict, expected: str) -> None:
    from healthpipe.runner import run

    # Never forward deployment secrets, browser tokens or ADC to a notebook kernel.
    with TemporaryDirectory(prefix="healthpipe-kernel-") as dirname, chdir(dirname):
        kernel = Path(dirname) / "kernels" / "python3"
        kernel.mkdir(parents=True)
        (kernel / "kernel.json").write_text(
            json.dumps(
                {
                    "argv": [sys.executable, "-m", "ipykernel_launcher", "-f", "{connection_file}"],
                    "language": "python",
                    "display_name": "Pinned Healthpipe Python",
                }
            )
        )
        os.environ.clear()
        os.environ.update(
            PATH=str(Path(sys.executable).parent) + os.pathsep + os.defpath,
            HOME=dirname,
            PYTHONPATH=str(checkout / "src"),
            PYTHONNOUSERSITE="1",
            PYTHONDONTWRITEBYTECODE="1",
            HEALTHPIPE_GIT_COMMIT=request["commit"],
            JUPYTER_PATH=dirname,
            MPLBACKEND="Agg",
            OMP_NUM_THREADS="1",
            OPENBLAS_NUM_THREADS="1",
            MKL_NUM_THREADS="1",
        )
        try:
            notebook = checkout / "pipelines" / request["entryPoint"] / "components/train/model_card.ipynb"
            actual = run(config_uri=config, run_id=request["runId"], notebook=notebook)
        except FileExistsError:
            raise ContractError(
                "The training ID is reserved. Reconcile this archive or retry with a new ID."
            ) from None
        require(actual == expected, "Trainer returned an unexpected archive path.")


def execute(command: str, root: Path, checkout: Path, request: dict) -> dict:
    if command == "repair":
        from receipts import repair

        return repair(root, request)
    if command == "bridge":
        from bridge import bridge

        return bridge(root, checkout, request)
    template, ir = qualify(root, checkout, request)
    if command == "compile":
        return {"template": template, "task": template["task"]}
    require(command in {"preflight", "stage", "train", "ingest", "evaluate"}, "Unsupported worker command.")
    from datasets import cohort

    model, env = (slug(field, request[field]) for field in ("model", "environment"))
    run = request["runId"]
    try:
        validate_run_id(run)
    except ValueError as exc:
        raise ContractError(str(exc)) from None
    base = safe_path(root, request["artifactUri"].rstrip("/"), destination=True)
    request["artifactUri"] = base
    archive = safe_path(root, f"{base}/{model}/{env}/runs/{run}", destination=True)
    managed = cloud(base)
    require(
        managed == cloud(request["inputManifest"]), "Destination inputs and outputs require the same mode."
    )
    require(not managed or command != "train", "Vertex training requires stage and managed submission.")
    config = request.get("configUri") or str(root / "configs" / env / model / f"{run}.json")
    require(not managed or cloud(config), "Managed training requires an explicit GCS configuration object.")
    require(managed == cloud(config), "Local training may only use local configurations.")
    safe_path(root, config, pinned=command == "ingest", destination=command not in {"ingest", "evaluate"})
    data = cohort(root, checkout, request)
    # The search space's insertion order determines enqueued trials. Preserve native order.
    payload = data.cfg.model_dump_json().encode()
    checksum = sha(payload)
    review = {
        "template": template,
        "configUri": config,
        "configSha256": checksum,
        "config": json.loads(payload),
        "archiveUri": archive,
        "dataset": data.dataset,
        "split": data.split,
        "basis": data.basis,
    }
    if command == "preflight":
        return review
    require(
        "config" not in request or request["config"] == review["config"],
        "The submitted native configuration differs from the approved recipe.",
    )
    require(
        request["templateSha256"] == template["sha256"] and request["configSha256"] == checksum,
        "Effective configuration changed after review. Start a new review.",
    )
    if command == "evaluate":
        from receipts import evaluate

        return evaluate(root, request, data)
    if command in {"train", "stage"}:
        config = review["configUri"] = publish(root, config, payload)
        if command == "stage":
            return {**review, "templateSpec": ir, "parameters": {"config_uri": config, "run_id": run}}
        train_local(checkout, config, request, archive)
    if managed:
        trainer = request.get("trainer", {})
        require(
            request.get("job")
            and generation(config)
            and trainer.get("job") == request["job"]
            and trainer.get("archiveUri") == archive
            and trainer.get("runId") == run
            and trainer.get("state") == "SUCCEEDED",
            "Trainer execution and canonical_run metadata must match the frozen Vertex job.",
        )
    from receipts import ingest

    return ingest(root, checkout, request, data, review)
