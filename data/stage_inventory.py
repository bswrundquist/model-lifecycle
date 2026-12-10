"""Inventory catalog counts and stage verified snapshot registrations without switching writes."""

import argparse
import json
import subprocess
from pathlib import Path

from registration import APP, TABLES, register, snapshot_rows


def counts(*, project: str, dataset: str, region: str) -> dict:
    tables = json.loads(
        subprocess.check_output(
            ["bq", "--quiet", "--format=json", "ls", f"{project}:{dataset}"]
        )
        or "[]"
    )
    present = {t["tableReference"]["tableId"] for t in tables}
    result_by_table = {t: None for t in TABLES.values()}
    if not present.intersection(TABLES.values()):
        return result_by_table
    sql = " UNION ALL ".join(
        f"SELECT '{table}' AS name, COUNT(*) AS row_count FROM `{project}.{dataset}.{table}`"
        for table in TABLES.values()
        if table in present
    )
    result = json.loads(
        subprocess.check_output(
            [
                "bq",
                "--quiet",
                "--format=json",
                "--project_id=" + project,
                "--location=" + region,
                "query",
                "--use_legacy_sql=false",
                "--maximum_bytes_billed=1073741824",
                sql,
            ]
        )
    )
    result_by_table.update({r["name"]: int(r["row_count"]) for r in result})
    return result_by_table


def main() -> None:
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--register", action="store_true")
    args.add_argument("--output", type=Path, required=True)
    opts = args.parse_args()
    registry = json.loads((APP / "infra/stage-bindings.json").read_bytes())
    result = {}
    for key, b in registry["bindings"].items():
        if opts.register and key.endswith("-standalone"):
            for f in sorted(
                (APP / "public/datasets" / b["stage"]).glob(
                    "patient-observations*.json"
                )
            ):
                register(binding=b, rows=snapshot_rows(json.loads(f.read_bytes())))
        result[key] = counts(
            project=b["project"], dataset=b["dataset"], region=b["region"]
        )
    shared = registry["bindings"]["dev-shared"]
    result["named-trial"] = counts(
        project=shared["project"],
        dataset="model_lifecycle_schema_trial_01",
        region=shared["region"],
    )
    opts.output.write_text(json.dumps(result, indent=2) + "\n")


if __name__ == "__main__":
    main()
