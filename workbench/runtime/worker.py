"""One narrow, single-request boundary to the trusted Healthpipe runtime."""

from __future__ import annotations

import contextlib
import json
import os
import subprocess
import sys
import tomllib
from functools import partial
from importlib.metadata import version
from pathlib import Path

from pins import ContractError, cloud, encode, require

REQUEST_FIELDS = {
    "root",
    "task",
    "target",
    "model",
    "environment",
    "publication",
    "horizonlessRegression",
    "entryPoint",
    "commit",
    "resources",
    "runId",
    "operationId",
    "attempt",
    "job",
    "project",
    "region",
    "artifactUri",
    "budget",
    "templateUri",
    "templateSha256",
    "trainImage",
    "renderImage",
    "featureSet",
    "operatingRule",
    "features",
    "inputManifest",
    "manifestSha256",
    "fingerprint",
    "dataProject",
    "inputBuckets",
    "rows",
    "split",
    "owner",
    "sensitivity",
    "contractVersion",
    "configUri",
    "configSha256",
    "config",
    "trainer",
    "renderer",
    "receipt",
    "registration",
    "evaluationRoot",
    "repairId",
    "bridgeManifest",
    "bridgeAssignmentUri",
}
INSPECTION_FIELDS = {"previewRule", "previewCutoff"}


def checkout_for(expected: str | None) -> Path:
    default = Path(__file__).resolve().parents[3] / "vertex-ai-pipelines"
    checkout = Path(os.environ.get("HEALTHPIPE_ROOT", default)).resolve(strict=True)

    def git(*args):
        return subprocess.check_output(
            ["git", "-C", str(checkout), *args], timeout=10, text=True, stderr=subprocess.DEVNULL
        ).strip()

    commit = git("rev-parse", "HEAD")
    require(expected is None or commit == expected, "The worker checkout differs from the pinned commit.")
    require(
        not git(
            "status",
            "--porcelain",
            "--untracked-files=all",
            "--",
            "src",
            "pipelines",
            "components",
            "uv.lock",
            "pyproject.toml",
        ),
        "Worker code or dependency lock differs from the pinned commit. Use a clean worker checkout.",
    )
    require(sys.version_info[:2] == (3, 12), "Use the Healthpipe locked Python 3.12 runtime.")
    lock = tomllib.loads((checkout / "uv.lock").read_text())
    for package in (
        "numpy",
        "pandas",
        "pyarrow",
        "scipy",
        "scikit-learn",
        "joblib",
        "threadpoolctl",
        "google-cloud-storage",
        "kfp",
        "optuna",
        "pydantic",
        "nbconvert",
        "papermill",
        "ipykernel",
    ):
        require(
            version(package) in {p["version"] for p in lock["package"] if p["name"] == package},
            f"{package} is outside the pinned worker lock. Run uv sync --locked --python 3.12.",
        )
    sys.path[1:1] = [str(checkout / "src")]
    os.environ.update(
        HEALTHPIPE_GIT_COMMIT=commit,
        PYTHONDONTWRITEBYTECODE="1",
        MPLBACKEND="Agg",
        OMP_NUM_THREADS="1",
        OPENBLAS_NUM_THREADS="1",
        MKL_NUM_THREADS="1",
    )
    return checkout


def dispatch(command: str, request: dict) -> dict:
    # A single worker process consumes exactly one request and one scoped identity.
    # Remove credentials before starting even the Git subprocess.
    token = os.environ.pop("WB_ACCESS_TOKEN", None)
    allowed = REQUEST_FIELDS | INSPECTION_FIELDS if command == "check-metrics" else REQUEST_FIELDS
    require(
        isinstance(request, dict) and set(request) <= allowed,
        "Unsupported worker field. Use the declared settings and trial budget.",
    )
    if "artifactUri" in request:
        for key in ("templateUri", "inputManifest", "configUri", "evaluationRoot"):
            require(
                not request.get(key) or cloud(request[key]) == cloud(request["artifactUri"]),
                "Cannot mix local files and GCS references in one destination.",
            )
    if token:
        from google.cloud import storage
        from google.oauth2.credentials import Credentials

        require(not os.getenv("STORAGE_EMULATOR_HOST"), "Cannot route delegated credentials to an emulator.")
        project = os.getenv("WB_QUOTA_PROJECT") or request.get("project")
        require(project, "Provide WB_QUOTA_PROJECT with scoped evaluator credentials.")
        storage.Client = partial(storage.Client, project=project, credentials=Credentials(token=token))
    root = Path(request["root"])
    require(root.is_absolute() and root != Path("/"), "Specify an absolute workspace root.")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    root = root.resolve()
    trusted = request.get("receipt", {}).get("template", {}) if command == "repair" else request
    checkout = checkout_for(None if command == "prepare" else trusted["commit"])
    if command == "prepare":
        from fixtures import prepare

        return prepare(root, checkout, request)
    if command == "source":
        from datasets import source_catalog

        return source_catalog(root, request)
    if command == "check-metrics":
        from operating_evidence import inspect

        return inspect(root, request)
    from launch import execute

    return execute(command, root, checkout, request)


def main() -> int:
    try:
        with contextlib.redirect_stdout(sys.stderr):
            command, path = sys.argv[1:]
            request = json.loads(sys.stdin.read() if path == "-" else Path(path).read_bytes())
            response = encode({"ok": True, **dispatch(command, request)})
    except Exception as exc:  # noqa: BLE001 — map every upstream failure to a safe API error
        # Never send a notebook traceback, row values, token, secret or SDK payload to the API.
        summary = (
            str(exc)
            if isinstance(exc, ContractError)
            else {
                "FileNotFoundError": "Required pinned object or trusted checkout is missing.",
                "Forbidden": "Identity denied access to a required object.",
                "PermissionError": "Identity denied access to a required file.",
                "NotFound": "Required cloud object or pinned generation is missing.",
                "PreconditionFailed": "Object generation changed. Recover the pinned version.",
                "JSONDecodeError": "Malformed JSON payload.",
                "KeyError": "Incomplete worker request or expected archive field missing.",
                "CalledProcessError": "The worker requires a trusted Git checkout.",
                "ModuleNotFoundError": "Worker dependencies missing. Sync the pinned checkout's uv.lock.",
            }.get(
                type(exc).__name__, "Worker failed. Check the authorized environment logs and archive status."
            )
        )
        if os.getenv("WORKBENCH_SYNTHETIC_DEBUG") == "1":
            import traceback

            traceback.print_exc(file=sys.stderr)
        print(json.dumps({"ok": False, "error": summary, "code": type(exc).__name__}))
        return 1
    print(response.decode())
    return 0


if __name__ == "__main__":
    sys.exit(main())
