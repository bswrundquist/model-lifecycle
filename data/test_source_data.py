from datetime import date

import polars as pl
from monthly_encounters import KEYS, LINK, encounter_tables
from source_data import TABLES, describe_columns, monthly_catalog


def test_every_generated_column_is_documented_with_its_key_and_joins():
    tables = encounter_tables(date(2026, 11, 1))
    assert set(TABLES) == set(tables)
    for name, frame in tables.items():
        doc = TABLES[name]
        assert list(doc["columns"]) == frame.columns, name
        assert all(text.endswith(".") for text in doc["columns"].values()), name
        assert doc["key"] == [KEYS[name]]
        for join in doc["joins"]:
            assert join["table"] in tables and set(join["on"]) <= set(frame.columns)
        if name in {"diagnoses", "labs", "medication_orders"}:
            assert doc["joins"] == [{"table": "encounters", "on": LINK}]


def test_column_profiles_count_nulls_and_avoid_seeded_defects_as_examples():
    labs = pl.DataFrame(
        {"result_value": [None, -1.0, 135.0, 140.0, 141.0], "status": ["final", "final", "final", "pending", "final"]}
    )
    value, status = describe_columns(labs, "labs")
    assert (value["kind"], value["nulls"], value["example"]) == ("decimal", 1, "137.5")
    assert (status["kind"], status["example"]) == ("text", "final")
    assert value["description"].startswith("Result in the row's unit")


def test_catalog_reports_dictionary_for_the_selected_month(tmp_path):
    folder = tmp_path / "month=2026-11" / "prod"
    folder.mkdir(parents=True)
    for name, frame in encounter_tables(date(2026, 11, 1)).items():
        frame.write_parquet(folder / f"{name}.parquet")
    catalog = monthly_catalog(tmp_path, "prod", None)
    encounters = next(f for f in catalog["files"] if f["name"] == "encounters")
    assert catalog["month"] == "2026-11"
    assert encounters["key"] == ["encounter_id"] and encounters["issues"]
    facility = next(c for c in encounters["columns"] if c["name"] == "facility_id")
    assert facility["nulls"] == 1 and facility["example"].startswith("FAC-")
    assert sum(catalog["encounterTypes"].values()) == encounters["rows"]
