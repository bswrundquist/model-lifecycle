"""Exercise the Vertex handoff contract without creating a cloud job or bucket."""

import hashlib
import io
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import jsonschema
import polars as pl
import pytest
from compile_smoke import APP, fit_sample_model
from google.api_core.exceptions import PreconditionFailed
from google.cloud import storage
from publisher import publish_challenger
from verify_roundtrip import ReplayMismatch, verify_refit


def test_selected_artifact_and_training_lineage_survive_publication(
    tmp_path, monkeypatch
):
    objects = {}
    bucket = Mock()
    monkeypatch.setattr(storage, "Client", lambda: Mock(bucket=lambda _: bucket))

    def put(name, contents):
        if not isinstance(contents, bytes):
            contents = json.dumps(contents).encode()
        generation = len(objects) + 1
        objects[name] = (contents, generation)
        return {
            "uri": "gs://sample/" + name,
            "generation": str(generation),
            "sha256": hashlib.sha256(contents).hexdigest(),
        }

    def blob(name, generation=None):
        handle = Mock()

        def reload():
            handle.generation = objects[name][1]

        def download(*, if_generation_match):
            contents, actual = objects[name]
            assert actual == if_generation_match and generation in (None, actual)
            return contents

        def upload(contents, *, content_type, if_generation_match):
            assert if_generation_match == 0 and content_type == "application/json"
            if name in objects:
                raise PreconditionFailed("Already exists")
            put(name, contents)
            reload()

        handle.reload = reload
        handle.download_as_bytes = download
        handle.open = lambda mode, **kwargs: io.BytesIO(download(**kwargs))
        handle.upload_from_string = upload
        return handle

    bucket.blob.side_effect = blob

    ds = put(
        "dataset",
        {
            "project": "readmission-review",
            "features": ["age_years"],
            "target": "outcome",
            "prediction_horizon_days": 14,
        },
    )
    split = put(
        "split",
        {
            "id": "assigned",
            "dataset": ds,
            "audit": {"counts": {"training": {"rows": 4}}},
        },
    )
    parquet = io.BytesIO()
    pl.DataFrame(
        {"age_years": [20, 35, 45, 65], "outcome": [0, 1, 0, 1]}
    ).write_parquet(parquet)
    inputs = put(
        "inputs",
        {
            "format": "model-lifecycle-model-inputs/v1",
            "dataset": ds,
            "assignment": split,
            "features": ["age_years"],
            "target": "outcome",
            "objects": [
                {**put("train", parquet.getvalue()), "split": "training"},
                {"split": "held_out_evaluation", "uri": "gs://sample/must-not-be-read"},
            ],
        },
    )
    files = {
        role: SimpleNamespace(
            uri="gs://sample/" + role, path=str(tmp_path / role), metadata={}
        )
        for role in [
            "model",
            "preprocessing",
            "input_schema",
            "output_schema",
            "environment",
        ]
    }
    lineage = fit_sample_model.python_func(inputs_manifest=inputs, **files)
    for role, artifact in files.items():
        put(role, Path(artifact.path).read_bytes())
    output = SimpleNamespace(
        uri="gs://sample/reports/challenger",
        path=str(tmp_path / "challenger.json"),
        metadata={},
    )
    args = {
        "pipeline_run_ref": "projects/training/locations/us-central1/pipelineJobs/example",
        "lineage": lineage,
        "model_name": "Selected pipeline model",
        "framework": "nearest-centroid",
        "challenger": output,
        **files,
    }
    publish_challenger.python_func(**args)
    first = Path(output.path).read_bytes()
    assert output.metadata["sha256"] == hashlib.sha256(first).hexdigest()
    report = json.loads(first)
    schema = json.loads((APP / "public/challenger-report.schema.json").read_text())
    jsonschema.validate(report, schema)
    assert (
        report["training_data"]["dataset_version_id"] == "gcs-dataset-" + ds["sha256"]
    )
    assert report["project_id"] == "readmission-review"
    assert report["training_data"]["target"] == "outcome"
    assert report["training_data"]["prediction_horizon_days"] == 14
    assert report["training_data"]["split_version_id"] == "gcs-split-assigned"
    assert report["pipeline_run_ref"] == args["pipeline_run_ref"]
    manifest, generation = objects[
        report["artifacts"]["manifest_uri"].removeprefix("gs://sample/")
    ]
    result_bytes, _ = objects["training-results/v1/example/results.json"]
    result = json.loads(result_bytes)
    assert result == {
        "schema_version": "1.0",
        "report": report,
        "training_metrics": {"rows": 4, "positives": 2},
    }
    # Historical challenger reports have the same training_data without the results envelope.
    training_audit = {"patients": 4, "rows": 4, "positives": 2}
    verify_refit(lineage=lineage, report=report, training_audit=training_audit)
    with pytest.raises(ReplayMismatch, match="counts"):
        verify_refit(lineage=lineage, report=report, training_audit={**training_audit, "positives": 3})
    with pytest.raises(ReplayMismatch, match="lineage"):
        verify_refit(lineage={**lineage, "split_version_id": "different"}, report=report, training_audit=training_audit)
    assert output.metadata["training_result_sha256"] == hashlib.sha256(result_bytes).hexdigest()
    assert report["artifacts"]["manifest_generation"] == str(generation)
    for role, ref in json.loads(manifest)["objects"].items():
        assert ref["sha256"] == files[role].metadata["sha256"]
        assert ref["generation"] == str(objects[role][1])
    publish_challenger.python_func(**args)
    assert Path(output.path).read_bytes() == first
    put("model", b"changed")
    with pytest.raises(ValueError, match="differs from the selected artifact"):
        publish_challenger.python_func(**args)
