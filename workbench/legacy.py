"""Legacy adapter. Actual KFP component functions with a local object transport."""

import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import sys
from datetime import datetime, timezone
from types import SimpleNamespace
from urllib.parse import urlsplit

import polars as pl
import yaml
from google.cloud import storage
from google.oauth2.credentials import Credentials

APP = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(APP / "data"), str(APP / "vertex")]
from template_spec import inspect_spec, BUNDLED
from recipe_scoring import load_bundle, score_auc, risks

ROLES = ("training", "validation", "held_out_evaluation")


def sha(data):
    return hashlib.sha256(data).hexdigest()


def encode(value):
    return json.dumps(value, sort_keys=True, allow_nan=False).encode()


def check(condition, message):
    if not condition:
        raise ContractError(message)


class ContractError(ValueError):
    pass


class LocalBlob:
    """Generation matching for local synthetic transport (no cloud credentials)."""

    def __init__(self, path):
        self.path = path

    def reload(self):
        self.generation = int(sha(self.path.read_bytes())[:16], 16)

    def download_as_bytes(self, *, if_generation_match):
        data = self.path.read_bytes()
        check(
            int(sha(data)[:16], 16) == int(if_generation_match), "Local object changed."
        )
        return data

    def open(self, mode, **kwargs):
        return io.BytesIO(self.download_as_bytes(**kwargs))

    def upload_from_string(self, data, *, content_type, if_generation_match):
        check(if_generation_match == 0, "Require create-only publication.")
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open("xb") as handle:
            handle.write(data)
        self.reload()


class Objects:
    def __init__(self, root, request):
        self.root = root
        self.cloud = request.get("artifactUri", "").startswith("gs://")
        self.client = None
        if self.cloud:
            self.client = storage.Client(
                project=request["project"],
                credentials=Credentials(os.environ.pop("WB_ACCESS_TOKEN")),
            )
        self.boundary = request.get("dataRoot", "")
        self.archive = ""

    def uri(self, path):
        return "gs://local/" + str(path.relative_to(self.root))

    def blob(self, name, generation=None):
        path = (self.root / name).resolve()
        check(path.is_relative_to(self.root), "Object outside workspace.")
        return LocalBlob(path)

    def bucket(self, bucket):
        check(bucket == "local", "Unsupported local bucket.")
        return self

    def read(self, uri, generation=None):
        parts = urlsplit(uri)
        if self.cloud:
            check(
                any(
                    p and uri.startswith(p.rstrip("/") + "/")
                    for p in (self.boundary, self.archive)
                ),
                "Legacy object outside the authorized destination.",
            )
            blob = self.client.bucket(parts.netloc).blob(
                parts.path.lstrip("/"),
                generation=int(generation) if generation else None,
            )
        else:
            blob = self.bucket(parts.netloc).blob(parts.path.lstrip("/"))
        blob.reload()
        gen = int(generation or blob.generation)
        return blob.download_as_bytes(if_generation_match=gen), str(gen)

    def get(self, ref):
        data, _ = self.read(ref["uri"], ref["generation"])
        check(sha(data) == ref["sha256"], "Legacy publication digest mismatch.")
        return data


def prepare(store, request):
    env, model = request["environment"], request["model"]
    folder = store.root / "legacy" / env / model
    folder.mkdir(parents=True, exist_ok=True)

    def put(name, data):
        data = data if isinstance(data, bytes) else encode(data)
        path = folder / name
        if not path.exists():
            path.write_bytes(data)
        check(path.read_bytes() == data, "Existing synthetic object differs.")
        return {
            "uri": store.uri(path),
            "generation": str(int(sha(data)[:16], 16)),
            "sha256": sha(data),
        }

    common = {"features": ["marker", "age"], "target": "event"}
    dataset = put(
        "dataset.json",
        {**common, "project": model, "environment": env, "prediction_horizon_days": 14},
    )
    objects = []
    for i, role in enumerate(ROLES):
        values = [int(sha(f"{env}-{i}-{j}".encode())[:6], 16) % 101 for j in range(100)]
        rows = pl.DataFrame(
            {
                "patient_id": [f"{env}-{role}-{j}" for j in range(100)],
                "prediction_date": [f"2026-0{1 + 2 * i}-01"] * 100,
                "marker": values,
                "age": list(range(100)),
                "event": [int(v + j % 17 > 60) for j, v in enumerate(values)],
            }
        )
        buf = io.BytesIO()
        rows.write_parquet(buf)
        objects.append({**put(role + ".parquet", buf.getvalue()), "split": role})
    split = put(
        "assignment.json",
        {
            "dataset": dataset,
            "strategy": "patient_time",
            "id": sha(encode(objects)),
            "audit": {"counts": {role: {"rows": 100} for role in ROLES}},
        },
    )
    manifest = put(
        "inputs.json",
        {
            **common,
            "format": "model-lifecycle-model-inputs/v1",
            "dataset": dataset,
            "strategy": "patient_time",
            "assignment": split,
            "objects": objects,
        },
    )
    return {
        **common,
        "id": model + "--" + env,
        "model": model,
        "revision": 0,
        "task": "binary",
        "split": "patient_time",
        "inputManifest": str(folder / "inputs.json"),
        "manifestSha256": manifest["sha256"],
        "fingerprint": dataset["sha256"],
        "environment": env,
        "rows": 300,
        "contractVersion": "model-lifecycle-model-inputs/v1",
        "owner": "Synthetic test publisher",
        "sensitivity": "synthetic",
        "dataProject": "synthetic-local",
    }


def execute(action, request):
    root = Path(request["root"]).resolve()
    store = Objects(root, request)
    if action == "prepare":
        return prepare(store, request)
    model, env, run = request["model"], request["environment"], request["runId"]
    archive = f"{request['artifactUri']}/{model}/{env}/runs/{run}"
    store.archive = archive if store.cloud else store.uri(Path(archive))
    uri = request["inputManifest"]
    path = uri.split("#")[0] if store.cloud else store.uri(Path(uri))
    data, gen = store.read(path, urlsplit(uri).fragment or None)
    check(
        sha(data) == request["manifestSha256"], "Model input manifest digest mismatch."
    )
    pin = {"uri": path, "generation": gen, "sha256": sha(data)}
    inputs = json.loads(data)
    ds, split = (json.loads(store.get(inputs[k])) for k in ["dataset", "assignment"])
    check(
        inputs["format"] == "model-lifecycle-model-inputs/v1"
        and split["dataset"] == inputs["dataset"]
        and ds["project"] == model
        and ds["target"] == inputs["target"] == request["target"]
        and inputs["features"] == ds["features"]
        and inputs["strategy"] == split["strategy"] == "patient_time",
        "Expected matching legacy dataset, target and patient_time assignment.",
    )
    features, target = ds["features"], ds["target"]
    check(
        features == request["registration"]["features"],
        "Legacy feature order differs from registration.",
    )
    rows, groups, roles = {}, set(), []
    boundary = None
    check(
        set(o["split"] for o in inputs["objects"]) == set(ROLES),
        "Expected exactly three legacy roles.",
    )
    for role in ROLES:
        frame = pl.concat(
            [
                pl.read_parquet(io.BytesIO(store.get(o)))
                for o in inputs["objects"]
                if o["split"] == role
            ]
        )
        check(
            frame.height == split["audit"]["counts"][role]["rows"]
            and set(frame[target]) == {0, 1},
            "Role support or row count failed.",
        )
        check(
            not frame.select("patient_id", "prediction_date").is_duplicated().any(),
            "Duplicate patient observation.",
        )
        patients = set(frame["patient_id"])
        check(
            not groups.intersection(patients) and None not in patients,
            "Patient leakage in legacy roles.",
        )
        groups.update(patients)
        start, end = (
            datetime.fromisoformat(str(v))
            for v in (frame["prediction_date"].min(), frame["prediction_date"].max())
        )
        check(
            boundary is None or (start - boundary).days > ds["prediction_horizon_days"],
            "Insufficient label maturity.",
        )
        boundary = end
        roles.append(
            {
                "name": role,
                "used": role != "validation",
                "rows": frame.height,
                "patients": len(patients),
                "meaning": {
                    "training": "Fit",
                    "validation": "Development only",
                    "held_out_evaluation": "Frozen test",
                }[role],
            }
        )
        rows[role] = frame
    if store.cloud:
        src, gen = request["templateUri"].split("#")
        storage_ref = urlsplit(src)
        content = (
            store.client.bucket(storage_ref.netloc)
            .blob(storage_ref.path[1:], generation=int(gen))
            .download_as_bytes(if_generation_match=int(gen))
        )
    else:
        content = BUNDLED.read_bytes()
    check(
        not request.get("templateSha256") or sha(content) == request["templateSha256"],
        "Legacy KFP template changed.",
    )
    spec = yaml.safe_load(content)
    try:
        publisher = inspect_spec(spec=spec)
    except (KeyError, ValueError) as exc:
        raise ContractError(
            f"Invalid legacy input or challenger output contract. {exc}"
        ) from None
    check(
        spec["pipelineInfo"]["name"] == request["entryPoint"],
        "Legacy template name differs from the entry point.",
    )
    tasks = spec["root"]["dag"]["tasks"]
    trainer = (
        tasks[publisher]
        .get("inputs", {})
        .get("artifacts", {})
        .get("model", {})
        .get("taskOutputArtifact", {})
        .get("producerTask")
    )
    check(
        trainer in tasks and trainer != publisher,
        "The challenger must receive a fitted model from an identifiable trainer task.",
    )
    check(
        not any("dag" in c for c in spec["components"].values()),
        "Use a flat legacy graph with an explicit model-producing training task.",
    )
    component = spec["components"][tasks[trainer]["componentRef"]["name"]]
    container = spec["deploymentSpec"]["executors"][component["executorLabel"]][
        "container"
    ]
    limits = container.get("resources", {})
    cpu, memory = request["resources"]["cpu"], request["resources"]["memory"]
    check(
        limits.get("resourceCpuLimit") == str(cpu)
        and limits.get("resourceMemoryLimit") == f"{memory}Gi"
        and limits.get("cpuLimit", cpu) == cpu
        and abs(limits.get("memoryLimit", memory * 2**30 / 1e9) - memory * 2**30 / 1e9)
        < 1e-6,
        "Legacy compiled resources differ from the binding. Match the immutable KFP task limits. The bundled graph uses 1 CPU and 1 GiB.",
    )
    for task in tasks.values():
        task["cachingOptions"] = {"enableCache": False}
    if store.cloud:
        for executor in spec["deploymentSpec"]["executors"].values():
            check(
                executor["container"]["image"] == request["trainImage"],
                "Legacy executor image is not approved.",
            )
    test = rows[ROLES[-1]]
    population = sha(
        encode(
            sorted(
                [str(p), str(t), int(y)]
                for p, t, y in test.select(
                    "patient_id", "prediction_date", target
                ).iter_rows()
            )
        )
    )
    basis = {
        "rows": test.height,
        "patients": roles[-1]["patients"],
        "positives": int(test[target].sum()),
        "cohortSha256": population,
        "target": target,
        "task": "binary",
        "horizonDays": ds["prediction_horizon_days"],
        "weights": "unit",
        "observationKey": "patient_id + prediction_date",
        "metricImplementation": "recipe_scoring.roc_auc/v1",
    }
    config = {"inputs_manifest": pin}
    if "training_parameters" in spec["root"]["inputDefinitions"]["parameters"]:
        config["training_parameters"] = spec["root"]["inputDefinitions"]["parameters"][
            "training_parameters"
        ]["defaultValue"]
    result = {
        "template": {
            "uri": request.get("templateUri") or str(BUNDLED),
            "sha256": sha(content),
            "publisher": publisher,
            "trainerTask": trainer,
            "resources": request["resources"],
            "trainImage": container["image"],
            "cache": False,
            "commit": request["commit"],
            "entryPoint": request["entryPoint"],
        },
        "config": config,
        "configUri": uri,
        "configSha256": sha(encode(config)),
        "archiveUri": archive,
        "dataset": {
            **request.get("registration", {}),
            "rows": sum(frame.height for frame in rows.values()),
            "fingerprint": inputs["dataset"]["sha256"],
            "split": "patient_time",
            "shards": inputs["objects"],
        },
        "basis": {**basis, "id": sha(encode(basis))},
        "split": {
            "id": split["id"],
            "roles": roles,
            "assignment": inputs["assignment"],
        },
    }
    if action == "preflight":
        return result
    check(
        request["configSha256"] == result["configSha256"],
        "Legacy configuration changed.",
    )
    if action == "stage":
        return {**result, "templateSpec": spec, "parameters": config}
    report_uri = store.archive + "/reports/challenger"
    started = datetime.now(timezone.utc).isoformat()
    if action == "train":
        check(not store.cloud, "Managed training must use Vertex.")
        from compile_smoke import fit_sample_model
        from publisher import publish_challenger

        storage.Client = lambda: store
        Path(archive).mkdir(parents=True, exist_ok=False)

        def handle(name):
            return SimpleNamespace(
                uri=store.archive + "/" + name,
                path=str(Path(archive) / name),
                metadata={},
            )

        files = {
            k: handle(k)
            for k in (
                "model",
                "preprocessing",
                "input_schema",
                "output_schema",
                "environment",
            )
        }
        lineage = fit_sample_model.python_func(inputs_manifest=pin, **files)
        publish_challenger.python_func(
            pipeline_run_ref=request["job"],
            lineage=lineage,
            model_name="Centroid",
            framework="nearest-centroid",
            version_prefix="centroid",
            challenger=handle("reports/challenger"),
            **files,
        )
    if store.cloud:
        report_uri = request["trainer"]["uri"]
    raw, generation = store.read(report_uri)
    if store.cloud:
        check(sha(raw) == request["trainer"]["sha256"], "Challenger metadata mismatch.")
    report = json.loads(raw)
    check(
        report["project_id"] == model
        and report["pipeline_run_ref"]
        == request.get("trainer", {}).get("job", request["job"])
        and report["training_data"]["dataset_version_id"]
        == "gcs-dataset-" + inputs["dataset"]["sha256"]
        and report["training_data"]["split_version_id"] == "gcs-split-" + split["id"],
        "Legacy report identity differs.",
    )
    schema = {f: str(test.schema[f]) for f in features}
    fitted, prep, objects, manifest = load_bundle(
        store=store, report=report, feature_schema=schema
    )
    metrics = {"roc_auc": score_auc(model=fitted, rows=test, target=target)}
    fixture = pl.DataFrame({f: [0, 1] for f in features})
    expected = risks(model=fitted, rows=fixture)
    reloaded = load_bundle(store=store, report=report, feature_schema=schema)[0]
    check(risks(model=reloaded, rows=fixture) == expected, "Legacy replay failed.")
    artifacts = []
    for role, ref in {
        **objects,
        "manifest": manifest,
        "challenger": {"uri": report_uri, "generation": generation, "sha256": sha(raw)},
    }.items():
        name = ref["uri"].removeprefix(store.archive + "/")
        check(
            ref["uri"].startswith(store.archive + "/"), "Artifact escaped output root."
        )
        payload = store.get(ref)
        artifacts.append(
            {
                "kind": role,
                "path": name,
                "uri": archive + "/" + name,
                "size": len(payload),
                "contentType": "application/json",
                "sha256": sha(payload),
                "generation": ref["generation"] if store.cloud else sha(payload),
            }
        )
    return {
        **result,
        **{
            k: request[k]
            for k in [
                "model",
                "environment",
                "job",
                "runId",
                "attempt",
                "operationId",
                "task",
                "target",
            ]
        },
        "schemaVersion": 1,
        "adapter": "legacy-v1",
        "producer": "model-lifecycle",
        "parity": True,
        "metrics": metrics,
        "internal": {},
        "internalName": "",
        "selectedModel": {"id": report["model_version_id"], "family": fitted["family"]},
        "artifacts": artifacts,
        "card": None,
        "runtime": {
            "inputSchema": schema,
            "outputSchema": {"risk_score": "Float64"},
            "preprocessing": prep,
            "fixture": fixture.to_dict(as_series=False),
            "expectedOutput": expected,
        },
        "startedAt": started,
        "finishedAt": datetime.now(timezone.utc).isoformat(),
        "execution": ["fit", "publish", "score"],
    }


if __name__ == "__main__":
    try:
        with contextlib.redirect_stdout(sys.stderr):
            result = execute(sys.argv[1], json.load(sys.stdin))
        print(json.dumps({"ok": True, **result}, allow_nan=False))
    except Exception as exc:
        if os.getenv("WB_LEGACY_DEBUG"):
            import traceback

            traceback.print_exc()
        print(
            json.dumps(
                {
                    "ok": False,
                    "error": str(exc)
                    if isinstance(exc, ContractError)
                    else "Legacy contract failed: " + type(exc).__name__,
                }
            )
        )
        sys.exit(1)
