import copy
import json
from pathlib import Path
from unittest.mock import Mock

import ingest as receiver
import pytest
from google.api_core.exceptions import NotFound
from objects import document, sha
from routing import resolve


def test_finalized_result_verifies_and_replays_without_rescoring(monkeypatch):
    binding = resolve(stage="dev")
    project = binding["project"]
    name = "training-results/v1/example-fit/results.json"
    bucket = f"{project}-pipeline-runs"
    index_bucket = f"{project}-training-results"
    example = (
        Path(__file__).resolve().parents[1]
        / "public/contracts/training-result-v1.example.json"
    )
    result = json.loads(example.read_bytes())
    report = result["report"]
    inputs = binding["horizons"][report["project_id"]]
    report["training_data"]["dataset_version_id"] = (
        "gcs-dataset-" + inputs["dataset"]["sha256"]
    )
    report["training_data"]["split_version_id"] = (
        "gcs-split-" + inputs["assignment"]["uri"].split("/")[-2]
    )
    root = binding["root"].replace("{model}", report["project_id"])
    original = root + "example-fit/challenger"
    original_bytes = document(report)
    source_bytes = document(result)
    index_name = "verified-training-results/v1/example-fit.json"
    objects = {
        (bucket, name): (source_bytes, 11),
        (bucket, original.removeprefix(f"gs://{bucket}/")): (original_bytes, 12),
    }
    job = {
        "name": report["pipeline_run_ref"],
        "state": "PIPELINE_STATE_SUCCEEDED",
        "serviceAccount": binding["runner"],
        "labels": {
            "ml_project": report["project_id"],
            "ml_binding": binding["revision"],
            "ml_purpose": "train",
            "ml_receipt": "a" * 63,
        },
        "runtimeConfig": {
            "gcsOutputDirectory": root,
            "parameterValues": {"inputs_manifest": inputs["input"]},
        },
        "jobDetail": {
            "taskDetails": [
                {
                    "outputs": {
                        "challenger": {
                            "artifacts": [
                                {
                                    "uri": original,
                                    "metadata": {
                                        "sha256": sha(original_bytes),
                                        "training_result_sha256": sha(source_bytes),
                                    },
                                }
                            ]
                        }
                    }
                }
            ]
        },
    }
    http = Mock()
    http.get.return_value.json.return_value = job

    def blob(bucket_name, object_name, generation=None):
        key = (bucket_name, object_name)
        handle = Mock(generation=generation, path=object_name)

        def reload(*, if_generation_match=None, timeout):
            data, actual = objects[key]
            if generation not in (None, actual) or if_generation_match not in (
                None,
                actual,
            ):
                raise NotFound("Generation unavailable.")
            handle.size = len(data)
            handle.generation = actual

        def download(*, if_generation_match, timeout):
            reload(if_generation_match=if_generation_match, timeout=timeout)
            return objects[key][0]

        def upload(data, *, if_generation_match, timeout, content_type):
            assert if_generation_match == 0 and key not in objects
            objects[key] = data, 13
            reload(timeout=timeout)

        handle.exists.side_effect = lambda **_: key in objects
        handle.reload.side_effect = reload
        handle.download_as_bytes.side_effect = download
        handle.upload_from_string.side_effect = upload
        return handle

    def open_bucket(name):
        return Mock(
            name=name, blob=lambda path, generation=None: blob(name, path, generation)
        )

    client = Mock(bucket=open_bucket)
    manifest = Mock()
    manifest.get.return_value = document(
        {"audit": {"counts": {"training": result["training_metrics"]}}}
    )
    monkeypatch.setattr(receiver.GcsStore, "open", Mock(return_value=manifest))
    score = Mock(return_value={"metric": "roc_auc", "score": 0.82})
    monkeypatch.setattr(receiver, "validate", score)

    event = {
        "client": client,
        "http": http,
        "bucket": bucket,
        "training_bucket": bucket,
        "results_bucket": index_bucket,
        "name": name,
        "generation": "11",
        "project": project,
    }
    invalid = copy.deepcopy(job)
    invalid["jobDetail"]["taskDetails"][0]["outputs"]["challenger"]["artifacts"][0][
        "metadata"
    ]["training_result_sha256"] = "b" * 64
    http.get.return_value.json.return_value = invalid
    with pytest.raises(ValueError, match="result generation"):
        receiver.ingest(**event)
    assert (index_bucket, index_name) not in objects

    http.get.return_value.json.return_value = job
    receiver.ingest(**event)
    receipt = json.loads(objects[index_bucket, index_name][0])
    assert receipt["event"]["generation"] == "11"
    assert receipt["source"]["generation"] == "12"
    assert receipt["validation"]["score"] == 0.82
    score.assert_called_once()
    receiver.ingest(**event)
    score.assert_called_once()

    with pytest.raises(NotFound):
        receiver.ingest(**{**event, "generation": "10"})
