"""Compile the seven real KFP entry points or qualify a precompiled immutable IR."""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

import yaml
from healthpipe.config import Config, Resources
from pins import ContractError, cloud, digest, publish, read, require, safe_path, sha
from pydantic import ValidationError

IMAGE = re.compile(r"[a-zA-Z0-9.\-_/]+@sha256:[a-f0-9]{64}")


def preset(checkout: Path, entry: str) -> dict:
    require(re.fullmatch(r"[a-z][a-z0-9_]{0,80}", entry), "Invalid Healthpipe module name.")
    folder = checkout / "pipelines" / entry
    component = folder / "components" / "train"
    for asset in (folder / "pipeline.py", component / "config.yaml", component / "model_card.ipynb"):
        require(
            asset.is_file() and asset.resolve() == asset,
            "Expected a qualified pipeline.py and components/train config.yaml and model_card.ipynb.",
        )
    return yaml.safe_load((component / "config.yaml").read_bytes())


def compile_source(checkout: Path, entry: str, cfg: dict, train: str, render: str) -> bytes:
    """Import the reviewed entry point only in a short-lived compiler without evaluator credentials."""
    with TemporaryDirectory(prefix="kfp-compile-") as work:
        output = Path(work) / "pipeline.yaml"
        config = Path(work) / "compile.yaml"
        config.write_text(yaml.safe_dump(cfg, sort_keys=False))
        result = subprocess.run(
            [
                sys.executable,
                "-m",
                f"pipelines.{entry}.pipeline",
                "--config",
                str(config),
                "--train-image",
                train,
                "--render-image",
                render,
                "--output",
                str(output),
            ],
            check=False,
            cwd=work,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=90,
            env={
                "PATH": str(Path(sys.executable).parent) + os.pathsep + os.defpath,
                "HOME": work,
                "PYTHONPATH": os.pathsep.join([str(checkout / "src"), str(checkout)]),
                "PYTHONDONTWRITEBYTECODE": "1",
                "PYTHONNOUSERSITE": "1",
                "MPLBACKEND": "Agg",
            },
        )
        require(
            result.returncode == 0 and output.is_file() and output.stat().st_size <= 8 << 20,
            "Isolated KFP compilation failed. Check the trusted entry point and resource preset.",
        )
        return output.read_bytes()


def checked_config(fields: dict) -> Config:
    try:
        return Config.model_validate(fields)
    except ValidationError as exc:
        error = exc.errors(include_input=False)[0]
        details = ".".join(map(str, error["loc"])) or "study"
        raise ContractError(f"Invalid Healthpipe {details}: {error['msg']}") from None


def validate_ir(spec: dict, entry: str, expected: Resources) -> tuple[str, str]:
    """Validate launch shape, role routing, task limits and cache behavior together."""
    from google.protobuf.json_format import ParseDict, ParseError
    from kfp.pipeline_spec import pipeline_spec_pb2

    try:
        ParseDict(spec, pipeline_spec_pb2.PipelineSpec())
    except (ParseError, ValueError, TypeError):
        raise ContractError("Invalid KFP v2 pipeline. Compile the registered entry point again.") from None
    name = entry.replace("_", "-")
    require(
        spec["schemaVersion"].startswith("2.") and spec["pipelineInfo"]["name"] == name,
        "Template pipeline identity differs from the registered entry point.",
    )
    root = spec["root"]
    inputs = root["inputDefinitions"]
    params = inputs["parameters"]
    require(
        set(params) == {"config_uri", "run_id"}
        and not inputs.get("artifacts")
        and all(p["parameterType"] == "STRING" for p in params.values()),
        "Healthpipe requires only string config_uri and run_id parameters.",
    )
    outputs = {
        name: d["artifactType"]["schemaTitle"] for name, d in root["outputDefinitions"]["artifacts"].items()
    }
    require(
        outputs
        == {"executed_notebook": "system.Artifact", "metrics": "system.Metrics", "model_card": "system.HTML"},
        "Expected typed model_card, executed_notebook and metrics outputs.",
    )
    train, render = name + "-train", "nbconvert"
    tasks = root["dag"]["tasks"]
    require(
        set(tasks) == {train, render}, "The Healthpipe v1 graph requires a trainer and nbconvert renderer."
    )
    require(
        not any(t.get("cachingOptions", {}).get("enableCache", False) for t in tasks.values()),
        "Disable task caching in both the trainer and renderer before qualification.",
    )
    require(
        tasks[train]["inputs"]["parameters"] == {key: {"componentInputParameter": key} for key in params},
        "The trainer does not consume both launch parameters directly.",
    )
    renderer = tasks[render]["inputs"]
    require(
        renderer["artifacts"]["executed_notebook"]["taskOutputArtifact"]
        == {"producerTask": train, "outputArtifactKey": "executed_notebook"}
        and renderer["parameters"]["view"]["runtimeValue"]["constant"] == "card",
        "Renderer must consume the trainer notebook in card mode.",
    )
    for output, (task, key) in {
        "executed_notebook": (train, "executed_notebook"),
        "metrics": (train, "metrics"),
        "model_card": (render, "html"),
    }.items():
        selectors = root["dag"]["outputs"]["artifacts"][output]["artifactSelectors"]
        require(
            selectors == [{"producerSubtask": task, "outputArtifactKey": key}],
            f"Unsupported output mapping for {output}.",
        )
    executors = spec["deploymentSpec"]["executors"]
    require(len(executors) == 2, "Expected exactly two compiled executors.")
    images = []
    for task, cpu, memory in ((train, expected.cpu, expected.memory_gb), (render, 1, 2)):
        component = spec["components"][tasks[task]["componentRef"]["name"]]
        container = executors[component["executorLabel"]]["container"]
        limits = container["resources"]
        require(
            limits.get("resourceCpuLimit") == str(cpu)
            and limits.get("resourceMemoryLimit") == f"{memory}Gi"
            and limits.get("cpuLimit", cpu) == cpu
            and abs(limits.get("memoryLimit", memory * 2**30 / 1e9) - memory * 2**30 / 1e9) < 1e-6,
            f"Compiled limits differ for {task}. Recompile with the requested CPU and GiB.",
        )
        images.append(container["image"])
        if task == train:
            require(
                {"name": "HEALTHPIPE_IMAGE", "value": container["image"]} in container.get("env", []),
                "Trainer must record its actual compiled image.",
            )
    return images[0], images[1]


def qualify(root: Path, checkout: Path, request: dict) -> tuple[dict, dict]:
    entry = request["entryPoint"]
    cfg = preset(checkout, entry)
    limits = request["resources"]
    require(
        set(limits) == {"cpu", "memory"} and all(type(v) is int for v in limits.values()),
        "Specify integer cpu and memory (GiB) only.",
    )
    cfg["resources"] = {"cpu": limits["cpu"], "memory_gb": limits["memory"]}
    resources = checked_config(cfg).resources
    train, render = request.get("trainImage"), request.get("renderImage")
    uri = request.get("templateUri")
    managed = cloud(request.get("artifactUri", "")) or (uri is not None and cloud(uri))
    if train or render:
        require(
            all(IMAGE.fullmatch(image or "") for image in [train, render]),
            "Both registered component images must use immutable @sha256 digests.",
        )
    if uri:
        safe_path(root, uri, pinned=True)
        require(request.get("templateSha256"), "Registration requires a template SHA-256.")
        payload, _ = read(root, uri, request["templateSha256"])
    else:
        require(
            not managed or train, "Vertex compilation requires digest-pinned trainer and renderer images."
        )
        train = train or f"healthpipe/pipelines/{entry}/components/train:dev"
        render = render or "healthpipe/components/nbconvert:dev"
        # Only local transport reuses the compiled graph. Managed preflight
        # always starts with the trusted source and publishes its digest-addressed object.
        key = digest([request["commit"], entry, limits, train, render, 1])
        path = root / "templates" / f"{key}.yaml"
        uri = safe_path(root, str(path))
        if not managed and path.is_file():
            payload, _ = read(root, uri)
        else:
            payload = compile_source(checkout, entry, cfg, train, render)
    checksum = sha(payload)
    require(
        not request.get("templateSha256") or checksum == request["templateSha256"],
        "Pinned template SHA-256 mismatch. Restore the accepted template.",
    )
    try:
        ir = yaml.safe_load(payload)
        actual_train, actual_render = validate_ir(ir, entry, resources)
    except (yaml.YAMLError, KeyError, TypeError, AttributeError):
        raise ContractError("Malformed Healthpipe IR. Check trainer, renderer and output mapping.") from None
    require(
        not train or (train, render) == (actual_train, actual_render),
        "Compiled images differ from the registered pins.",
    )
    require(
        not managed or all(IMAGE.fullmatch(n) for n in [actual_train, actual_render]),
        "A Vertex template may only use digest-pinned images.",
    )
    if request.get("templateUri"):
        require(not managed or cloud(uri), "Managed precompiled templates require a pinned GCS object.")
        trusted = compile_source(checkout, entry, cfg, actual_train, actual_render)
        require(
            yaml.safe_load(trusted) == ir,
            "The registered graph differs from the trusted compiler, including commands and arguments.",
        )
    elif managed:
        config = safe_path(root, request["configUri"], destination=True)
        require(cloud(config), "Choose a GCS destination before publishing the compiled graph.")
        path = config.rsplit("/", 1)[0] + f"/templates/{checksum}.yaml"
        uri = publish(root, path, payload, "application/yaml")
    else:
        publish(root, uri, payload, "application/yaml")
    template = {
        "uri": uri,
        "sha256": checksum,
        "task": cfg["task"],
        "entryPoint": entry,
        "commit": request["commit"],
        "resources": limits,
        "rendererResources": {"cpu": 1, "memory": 2},
        "trainImage": actual_train,
        "renderImage": actual_render,
        "cache": False,
        "sdkVersion": ir.get("sdkVersion"),
        "trainerTask": entry.replace("_", "-") + "-train",
    }
    return template, ir
