"""Register verified evidence with the existing five-table BigQuery transaction."""

import fcntl
import json
import subprocess
import tempfile
from collections.abc import Mapping
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from google.auth.credentials import Credentials

APP = Path(__file__).resolve().parents[1]
TABLES = {
    "snapshots": "dataset_snapshots",
    "splits": "split_assignments",
    "submissions": "model_submissions",
    "scores": "evaluation_results",
    "deliveries": "data_deliveries",
}
PIN = ("uri", "generation", "sha256")


def pin(ref: Mapping[str, object]) -> dict[str, str]:
    result = {}
    for key in PIN:
        value = ref[key]
        if not isinstance(value, str) or not value:
            raise ValueError("Invalid evidence pin " + key)
        result[key] = value
    return result


def snapshot_rows(receipt: dict) -> dict:
    ds, ref = receipt["snapshot"], receipt["dataset"]
    project, ds_id, profile = (
        ds["project"],
        "gcs-dataset-" + ref["sha256"],
        ds["profile"],
    )
    snapshot = {
        "model_project_id": project,
        "dataset_version_id": ds_id,
        "dataset_key": ds.get("dataset_key", ds["root"] + "/model_data/"),
        "definition_version": ds.get("dataset_definition_version", 1),
        "parent_dataset_version_id": (
            "gcs-dataset-" + ds["parent"]["sha256"] if ds.get("parent") else None
        ),
        "manifest": pin(ref),
        "first_registration": pin(receipt["registration"]),
        "batch_inputs": [pin(r) for r in ds["batch"] if "uri" in r],
        "source_columns": [
            {"name": k, "source_type": v} for k, v in sorted(ds["schema"].items())
        ],
        "grain_columns": ds["grain"],
        "features": ds["features"],
        "target": ds["target"],
        "target_definition": ds["target_definition"],
        "horizon_days": ds["prediction_horizon_days"],
        "coverage_start": profile["start"],
        "coverage_end": profile["end"],
        "labels_through": ds["labels_through"],
        "observation_count": profile["rows"],
        "patient_count": profile["patients"],
        "published_at": ref["created_at"],
    }
    splits = []
    for a in receipt["assignments"]:
        counts = a["audit"]["counts"]
        splits.append(
            {
                "model_project_id": project,
                "split_version_id": "gcs-split-" + a["id"],
                "dataset_version_id": ds_id,
                "method": a["method"],
                "manifest": pin(a["manifest"]),
                "split_policy": pin(receipt["definition"]),
                "first_registration": pin(receipt["registration"]),
                "training_rows": counts["training"]["rows"],
                "validation_rows": counts["validation"]["rows"],
                "held_out_rows": counts["held_out_evaluation"]["rows"],
                "excluded_rows": a["audit"]["excluded_rows"],
            }
        )
    return {"snapshots": [snapshot], "splits": splits}


def sql_value(field: dict, path: str) -> str:
    name, typ = field["name"], field["type"]
    expr = path + "." + name
    if field.get("mode") == "REPEATED":
        nested = {**field, "mode": "NULLABLE", "name": "value"}
        sub = sql_value(nested, "item").replace("item.value", "item")
        return f"ARRAY(SELECT {sub} FROM UNNEST(JSON_QUERY_ARRAY({expr})) AS item)"
    if typ in ("RECORD", "STRUCT"):
        members = ", ".join(
            sql_value(f, expr) + " AS " + f["name"] for f in field["fields"]
        )
        return f"IF(JSON_TYPE({expr})='object', STRUCT({members}), NULL)"
    target = {"INTEGER": "INT64", "BOOLEAN": "BOOL"}.get(typ, typ)
    return f"CAST(JSON_VALUE({expr}) AS {target})"


def register(
    *, binding: dict, rows: dict, credentials: "Credentials | None" = None
) -> None:
    job_project, project, dataset = (
        binding["jobProject"],
        binding["project"],
        binding["dataset"],
    )
    base = [
        "bq",
        "--quiet",
        "--format=json",
        "--project_id=" + job_project,
        "--location=" + binding["region"],
    ]
    client = None
    if credentials is not None:
        from google.cloud import bigquery

        client = bigquery.Client(
            project=job_project, credentials=credentials, location=binding["region"]
        )
    sql = []
    for key, table in TABLES.items():
        sql.append(
            f"CREATE TEMP TABLE entered_{key} AS SELECT * FROM {table} WHERE FALSE;"
        )
        if not rows.get(key):
            continue
        if client is None:
            fields = json.loads(
                subprocess.check_output(
                    [*base, "show", "--schema", f"{project}:{dataset}.{table}"]
                )
            )
        else:
            fields = [
                f.to_api_repr()
                for f in client.get_table(f"{project}.{dataset}.{table}").schema
            ]
        projection = ", ".join(sql_value(field, "r") for field in fields)
        sql.append(
            f"INSERT INTO entered_{key} SELECT {projection} FROM UNNEST(JSON_QUERY_ARRAY(PARSE_JSON(@batch).{key})) AS r;"
        )
    sql.append((APP / "bigquery/register.sql").read_text())
    command = [
        *base,
        f"--dataset_id={project}:{dataset}",
        "query",
        "--use_legacy_sql=false",
        "--maximum_bytes_billed=1073741824",
        "--parameter=batch:STRING:" + json.dumps(rows, separators=(",", ":")),
    ]
    with (Path(tempfile.gettempdir()) / f"ml-register-{project}-{dataset}.lock").open(
        "a"
    ) as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if client is not None:
            from google.cloud import bigquery

            config = bigquery.QueryJobConfig(
                default_dataset=f"{project}.{dataset}",
                maximum_bytes_billed=1073741824,
                use_legacy_sql=False,
                query_parameters=[
                    bigquery.ScalarQueryParameter("batch", "STRING", json.dumps(rows))
                ],
            )
            client.query("\n".join(sql), job_config=config).result()
            return
        result = subprocess.run(
            command,
            input="\n".join(sql),
            check=False,
            text=True,
            stdout=subprocess.PIPE,
        )
        if result.returncode:
            raise ValueError("BigQuery registration failed: " + result.stdout[-2000:])
