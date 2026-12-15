#!/usr/bin/env python3
"""Render the same versioned definitions used by Terraform. No cloud side effects."""
import argparse
import json
from pathlib import Path
import re

ROOT = Path(__file__).parent
COLUMNS = json.loads((ROOT / "raw-v1.json").read_text())
VIEWS = json.loads((ROOT / "views.json").read_text())


def view_definitions():
    for name in ("integrity", "canonical", "current", "conflicts"):
        yield f"wb_{name}_v1", (ROOT / f"{name}.sql").read_text().strip()
    for sql in sorted((ROOT / "detail").glob("*.sql")):
        yield f"wb_{sql.stem}_v1", sql.read_text().strip()
    template = (ROOT / "history.sql").read_text().strip()
    for name, view in VIEWS.items():
        columns = []
        for alias, selector in sorted(view["columns"].items()):
            path, _, sql_type = selector.partition(":")
            expression = f"JSON_VALUE(payload, '$.{path}')"
            if sql_type:
                expression = f"SAFE_CAST({expression} AS {sql_type})"
            columns.append(f"{expression} AS {alias}")
        yield f"wb_{name}_v1", template.replace("__KIND__", view["kind"]).replace(
            "__COLUMNS__", ",\n  ".join(columns)
        )


def ddl(catalog):
    fields = ",\n  ".join(
        f"{col['name']} {col['type']}" + (" NOT NULL" if col["mode"] == "REQUIRED" else "")
        for col in COLUMNS
    )
    print(f"""CREATE TABLE IF NOT EXISTS `{catalog}.wb_raw_v1` (
  {fields}
)
PARTITION BY DATE(committed_at)
CLUSTER BY kind,model,environment,entity_id;""")
    for name, sql in view_definitions():
        print(f"\nCREATE OR REPLACE VIEW `{catalog}.{name}` AS\n{sql.replace('__CATALOG__', catalog)};")


def probe():
    # Exercise the real BigQuery parser and planner without existing tables, DDL,
    # writes, data access or a query charge. Called with bq query --dry_run.
    fields = ", ".join(f"CAST(NULL AS {col['type']}) AS {col['name']}" for col in COLUMNS)
    print(f"WITH wb_raw_v1 AS (SELECT {fields} FROM UNNEST(ARRAY<INT64>[]))")
    keys = []
    for name, sql in view_definitions():
        print(f", {name} AS (\n{sql.replace('__CATALOG__.', '')}\n)")
        keys.append(name)
    print("\nUNION ALL\n".join(f"SELECT '{key}' AS view_name, COUNT(*) AS row_count FROM {key}" for key in keys))


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--probe", action="store_true")
    mode.add_argument("--catalog", metavar="PROJECT.DATASET")
    args = parser.parse_args()
    if args.probe:
        probe()
    else:
        if not re.fullmatch(r"[a-z][a-z0-9-]{4,28}[a-z0-9]\.[A-Za-z_][A-Za-z0-9_]{0,1023}", args.catalog):
            parser.error("Expected a GCP project and dataset ID.")
        ddl(args.catalog)


if __name__ == "__main__":
    main()
