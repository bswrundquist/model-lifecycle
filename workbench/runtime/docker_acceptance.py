"""Container and GCS transport acceptance using the real two-task graph and isolated synthetic storage.

All resources are local and temporary. This is not a Vertex, IAM or managed GCS acceptance test.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from acceptance import CHECKOUT, WORKER, check
from google.auth.credentials import AnonymousCredentials
from google.cloud import storage
from kfp import components, local
from pins import generation, read, sha
from publish_synthetic import upload
from worker import checkout_for

EMULATOR = "fsouza/fake-gcs-server@sha256:797ce226d62f947c009dc40246b30cfb456b8473d8241407f9d6f2c04e4d69ef"
PROJECT = "synthetic-emulator"
BUCKET = "workbench-synthetic"


def docker(*args: str) -> str:
    return subprocess.check_output(["docker", *args], text=True, timeout=120).strip()


def images(stack: ExitStack, prefix: str | None, commit: str):
    tags = ("pipelines/simple_classification/components/train", "components/nbconvert")
    if not prefix:
        prefix = "wb-accept-" + uuid4().hex
        for path in tags:
            stack.callback(
                subprocess.run,
                ["docker", "image", "rm", f"{prefix}/{path}:synthetic"],
                check=False,
                stdout=subprocess.DEVNULL,
            )
        subprocess.run(
            [
                "make",
                "-C",
                str(CHECKOUT / "pipelines/simple_classification"),
                "build",
                "IMAGE_PREFIX=" + prefix,
                "TAG=synthetic",
                "PLATFORM=linux/amd64",
            ],
            check=True,
            timeout=1800,
        )
    digests = []
    for path in tags:
        image = json.loads(docker("image", "inspect", f"{prefix}/{path}:synthetic"))[0]
        check(
            image["Config"]["Labels"]["org.opencontainers.image.revision"] == commit,
            "Training image and worker revision mismatch.",
        )
        digest = next(
            name for name in image["RepoDigests"] if name.startswith(prefix + "/" + path + "@sha256:")
        )
        digests.append(digest)
    return digests


def execute(root: Path, command: str, request: dict, host: str):
    child = subprocess.run(
        [sys.executable, str(WORKER), command, "-"],
        input=json.dumps({**request, "root": str(root)}),
        text=True,
        check=False,
        capture_output=True,
        timeout=240,
        env={
            "HEALTHPIPE_ROOT": str(CHECKOUT.resolve()),
            "PYTHONDONTWRITEBYTECODE": "1",
            "WORKBENCH_SYNTHETIC_DEBUG": "1",
            "STORAGE_EMULATOR_HOST": host,
            "GOOGLE_CLOUD_PROJECT": PROJECT,
            "HOME": str(root),
            "PATH": os.environ["PATH"],
        },
    )
    check(child.returncode == 0, f"{command} failed. {child.stdout[:300]} {child.stderr[-1800:]}")
    return json.loads(child.stdout)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image-prefix", help="Reuse local :synthetic images built from this exact revision")
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    commit = subprocess.check_output(["git", "-C", str(CHECKOUT), "rev-parse", "HEAD"], text=True).strip()
    checkout = checkout_for(commit)
    from fixtures import prepare

    run = "run-" + uuid4().hex
    with ExitStack() as cleanup:
        root = Path(cleanup.enter_context(TemporaryDirectory(prefix="wb-docker-"))).resolve()
        trainer, renderer = images(cleanup, args.image_prefix, commit)
        network = "workbench-" + uuid4().hex
        docker("network", "create", "--internal", network)
        cleanup.callback(docker, "network", "rm", network)
        endpoint = "http://storage:4443"
        server = docker(
            "run",
            "-d",
            "-p",
            "127.0.0.1::4443",
            EMULATOR,
            "-backend",
            "memory",
            "-scheme",
            "http",
            "-external-url",
            endpoint,
        )
        cleanup.callback(docker, "rm", "-f", server)
        docker("network", "connect", "--alias", "storage", network, server)
        host = "http://" + docker("port", server, "4443/tcp")
        check(host.startswith("http://127.0.0.1:"), "Emulator must be bound to loopback only.")
        os.environ.update(STORAGE_EMULATOR_HOST=host, GOOGLE_CLOUD_PROJECT=PROJECT)
        client = storage.Client(
            project=PROJECT, credentials=AnonymousCredentials(), client_options={"api_endpoint": host}
        )
        bucket = client.bucket(BUCKET)
        bucket.versioning_enabled = True
        client.create_bucket(bucket, retry=None)
        base = f"gs://{BUCKET}"
        fixtures = prepare(root, checkout, {"environment": "qa", "dataProject": PROJECT})
        data = upload(root, base + "/published", fixtures)["datasets"]["binary"]
        request = {
            **data,
            "runId": run,
            "operationId": "op-" + uuid4().hex,
            "attempt": 1,
            "model": "admission",
            "entryPoint": "simple_classification",
            "commit": commit,
            "budget": 3,
            "project": PROJECT,
            "job": "docker-local/" + run,
            "artifactUri": base + "/archive",
            "resources": {"cpu": 2, "memory": 8},
            "configUri": f"{base}/configs/{run}.json",
            "trainImage": trainer,
            "renderImage": renderer,
        }
        review = execute(root, "preflight", request, host)
        check(not bucket.blob(f"configs/{run}.json").exists(), "Preflight wrote the training request early.")
        request.update(
            configSha256=review["configSha256"],
            templateUri=review["template"]["uri"],
            templateSha256=review["template"]["sha256"],
        )
        staged = execute(root, "stage", request, host)
        check(execute(root, "stage", request, host) == staged, "Staging retry changed immutable parameters.")
        request["configUri"] = staged["configUri"]
        check(
            generation(request["configUri"]) and generation(request["templateUri"]),
            "Missing launch generations.",
        )
        graph, _ = read(root, request["templateUri"], request["templateSha256"])
        local_copy = root / "compiled.yaml"
        local_copy.write_bytes(graph)
        local.init(
            runner=local.DockerRunner(
                network=network,
                platform="linux/amd64",
                entrypoint=[
                    "/usr/bin/env",
                    f"STORAGE_EMULATOR_HOST={endpoint}",
                    "GOOGLE_CLOUD_PROJECT=" + PROJECT,
                ],
                mem_limit="8g",
                nano_cpus=2_000_000_000,
            ),
            pipeline_root=str(root / "kfp"),
        )
        workflow = components.load_component_from_file(str(local_copy))
        job = workflow(**staged["parameters"])
        notebook = job.outputs["executed_notebook"]
        canonical = notebook.metadata.get("canonical_run")
        check(canonical == review["archiveUri"], "The trainer did not return the expected canonical archive.")
        html = Path(job.outputs["model_card"].path).read_bytes()
        check(b"<html" in html and b"</html>" in html, "Independent model-card renderer failed.")
        request["trainer"] = {
            "job": request["job"],
            "archiveUri": canonical,
            "runId": run,
            "state": "SUCCEEDED",
        }
        request["renderer"] = "succeeded"
        receipt = execute(root, "ingest", request, host)
        check(
            receipt["metrics"]["roc_auc"] == job.outputs["metrics"].metadata["roc_auc"],
            "Pipeline output metrics differ from verified archive evidence.",
        )
        card = receipt["card"]
        check(
            receipt["completion"]["canonicalCard"] == "verified" and card["contentType"] == "text/html",
            "The archived model card is not ready.",
        )
        card_name = card["uri"].split("/", 3)[3]
        bucket.blob(card_name).upload_from_string(b"unrelated", if_generation_match=int(card["generation"]))
        original, _ = read(root, card["uri"] + "#" + card["generation"], card["sha256"], limit=card["size"])
        check(len(original) == card["size"], "The pinned card version could not be recovered.")
        repaired = execute(root, "repair", {**request, "receipt": receipt, "repairId": "card-v2"}, host)
        check(
            repaired["artifact"]["uri"] != card["uri"] and repaired["source"]["kind"] == "notebook",
            "Renderer-only recovery did not version its output.",
        )
        # Change the latest manifest after ingestion. Replay must re-materialize
        # the pinned generation and its estimator, never the current prefix.
        pin = receipt["runtime"]["manifest"]
        name = pin["uri"].split("/", 3)[3]
        bucket.blob(name).upload_from_string(b"{}", if_generation_match=int(pin["generation"]))
        replay = execute(
            root, "evaluate", {**request, "receipt": receipt, "evaluationRoot": base + "/evaluation"}, host
        )
        # The Linux/amd64 trainer and native evaluator can use different BLAS
        # implementations. Keep full precision and report the observed absolute drift.
        observed = receipt["metrics"]
        scored = replay["metrics"]
        check(
            replay["parity"]
            and set(observed) == set(scored)
            and all((observed[k] is None) == (scored[k] is None) for k in observed),
            "Metric definitions differ.",
        )
        changes = {k: abs(v - scored[k]) for k, v in observed.items() if v is not None and v != scored[k]}
        check(max(changes.values(), default=0) <= 1e-12, f"Frozen replay differs: {changes}")
        record = {
            "transport": "Docker KFP runner and synthetic GCS emulator",
            "runId": run,
            "commit": commit,
            "templateSha256": request["templateSha256"],
            "trainImage": trainer,
            "renderImage": renderer,
            "configSha256": request["configSha256"],
            "artifactCount": len(receipt["artifacts"]),
            "rendererBytes": len(html),
            "rendererSha256": sha(html),
            "canonicalCardSha256": receipt["card"]["sha256"],
            "score": receipt["metrics"]["roc_auc"],
            "metric": "roc_auc",
            "testRows": receipt["basis"]["rows"],
            "generationReplayAfterNewManifest": True,
            "cardVersionReplay": True,
            "rendererRepairSha256": repaired["artifact"]["sha256"],
            "stageIdempotent": True,
            "cloudVerified": False,
            "replayAbsoluteDifferences": changes,
        }
        encoded = json.dumps(record, indent=2)
        print(encoded)
        if args.report:
            args.report.parent.mkdir(parents=True, exist_ok=True)
            args.report.write_text(encoded + "\n")


if __name__ == "__main__":
    main()
