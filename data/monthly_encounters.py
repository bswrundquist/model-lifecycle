# /// script
# requires-python = ">=3.11"
# dependencies = ["polars==1.27.1"]
# ///
"""Generate, append, and check the local synthetic encounter Parquet series."""

import argparse
import errno
import shutil
from calendar import monthrange
from datetime import date, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

import polars as pl
from cohort import daily_events, patient_roster

ROOT = Path(__file__).resolve().with_name("monthly_encounters")
FIRST_MONTH = date(2025, 12, 1)
ENVIRONMENTS = ("dev", "qa", "prod")
KEYS = {
    "patients": "patient_id",
    "encounters": "encounter_id",
    "diagnoses": "diagnosis_id",
    "labs": "lab_id",
    "medication_orders": "order_id",
}
LINK = ["patient_id", "encounter_id"]


def next_month(month: date) -> date:
    return month + timedelta(days=monthrange(month.year, month.month)[1])


def parse_month(value: str) -> date:
    try:
        month = date.fromisoformat(value + "-01")
        if value == month.isoformat()[:7]:
            return month
    except ValueError:
        pass
    raise argparse.ArgumentTypeError("Use YYYY-MM.")


def month_name(month: date) -> str:
    return f"month={month:%Y-%m}"


def roster_size(month: date) -> int:
    index = (month.year - FIRST_MONTH.year) * 12 + month.month - FIRST_MONTH.month
    # Match the published 512-patient May–September cohort and 576-patient October cohort.
    if index < 10:
        return min(432 + 16 * index, 512)
    return 576 + 16 * (index - 10)


def bucket(key: str, seed: int, size: int) -> pl.Expr:
    return (pl.col(key).hash(seed=seed) % size).cast(pl.Int32)


def encounter_tables(month: date) -> dict[str, pl.DataFrame]:
    size = roster_size(month)
    patients = (
        patient_roster(size)
        .select(
            "patient_id",
            "age_years",
            "chronic_conditions",
            preferred_language=bucket("patient_id", 2, 16).replace_strict(
                {0: None, 1: "es", 2: "es", 3: "fr"},
                default="en",
                return_dtype=pl.String,
            ),
        )
        .collect()
    )
    visits = (
        daily_events(month, next_month(month) - timedelta(days=1), size)
        .unpivot(
            on=["admission", "emergency", "outpatient"],
            index=["patient_id", "prediction_date"],
            variable_name="encounter_type",
        )
        .filter(pl.col("value") == 1)
        .with_columns(
            encounter_type=pl.col("encounter_type").replace({"admission": "inpatient"}),
            encounter_id=pl.concat_str(
                "patient_id", "prediction_date", "encounter_type", separator="/"
            ),
        )
        .with_columns(
            started_at=pl.col("prediction_date").cast(pl.Datetime("us"))
            + pl.duration(
                hours=pl.col("encounter_type").replace_strict(
                    {"outpatient": 8, "emergency": 14, "inpatient": 18}
                ),
                minutes=bucket("encounter_id", 3, 180),
            ),
            facility_id=pl.concat_str(pl.lit("FAC-"), bucket("patient_id", 4, 14) + 1),
            duration_minutes=pl.col("encounter_type").replace_strict(
                {"outpatient": 20, "emergency": 120, "inpatient": 1440}
            )
            * (1 + bucket("encounter_id", 5, 4)),
        )
        .with_columns(
            ended_at=pl.col("started_at") + pl.duration(minutes="duration_minutes")
        )
        .select(*LINK, "encounter_type", "started_at", "ended_at", "facility_id")
        .sort("started_at", "encounter_id")
        .collect()
    )
    visits = visits.with_columns(
        facility_id=pl.when(pl.int_range(pl.len()) != 0).then(pl.col("facility_id"))
    )
    # Optional feeds have different coverage, both across patients and across their visits.
    coded = visits.filter(bucket("encounter_id", 6, 100) < 87)
    code = bucket("encounter_id", 7, 4).replace_strict(
        {0: "I10", 1: "E11.9", 2: "R53.83", 3: "Z00.00"}
    )
    diagnoses = pl.concat(
        [
            coded.with_columns(position=pl.lit(1), diagnosis_code=code),
            coded.filter(bucket("encounter_id", 8, 100) < 24).with_columns(
                position=pl.lit(2), diagnosis_code=pl.lit("E78.5")
            ),
        ]
    ).select(
        *LINK,
        "position",
        "diagnosis_code",
        diagnosis_id=pl.concat_str("encounter_id", "position", separator="/dx/"),
    )
    tested = visits.filter(
        bucket("patient_id", 9, 100) < 91,
        bucket("encounter_id", 10, 100)
        < pl.when(pl.col("encounter_type") == "outpatient").then(28).otherwise(81),
    )
    # Some encounters have two analytes. Each test has its own row, unit and identifier.
    labs = (
        pl.concat(
            [
                tested.with_columns(
                    test_name=pl.lit("sodium"),
                    unit=pl.lit("mmol/L"),
                    result_value=(130 + bucket("encounter_id", 11, 20)).cast(
                        pl.Float64
                    ),
                ),
                tested.filter(bucket("encounter_id", 12, 100) < 66).with_columns(
                    test_name=pl.lit("hemoglobin"),
                    unit=pl.lit("g/dL"),
                    result_value=(95 + bucket("encounter_id", 13, 80)) / 10,
                ),
            ]
        )
        .select(
            *LINK,
            "test_name",
            "result_value",
            "unit",
            specimen_at=pl.col("started_at") + pl.duration(minutes=5),
            lab_id=pl.concat_str("encounter_id", "test_name", separator="/lab/"),
        )
        .sort("specimen_at", "lab_id")
        .with_row_index("row")
    )
    labs = (
        labs.with_columns(
            status=pl.when((pl.col("row") >= 3) & (bucket("lab_id", 14, 100) < 5))
            .then(pl.lit("pending"))
            .otherwise(pl.lit("final"))
        )
        .with_columns(
            result_value=pl.when((pl.col("status") == "pending") | (pl.col("row") == 0))
            .then(None)
            .when(pl.col("row") == 1)
            .then(-1.0)
            .otherwise(pl.col("result_value"))
        )
        .drop("row")
    )
    labs = pl.concat([labs, labs.slice(2, 1)])
    orders = visits.filter(
        bucket("patient_id", 15, 100) < 78,
        bucket("encounter_id", 16, 100) < 33,
    ).select(
        *LINK,
        ordered_at=pl.col("started_at") + pl.duration(minutes=12),
        order_id=pl.concat_str("encounter_id", pl.lit("rx/1"), separator="/"),
        medication=bucket("encounter_id", 17, 4).replace_strict(
            {0: "amlodipine", 1: "metformin", 2: "atorvastatin", 3: "acetaminophen"}
        ),
    )
    return {
        "patients": patients,
        "encounters": visits,
        "diagnoses": diagnoses,
        "labs": labs,
        "medication_orders": orders,
    }


def audit_tables(tables: dict[str, pl.DataFrame], month: date) -> dict[str, int]:
    patients, visits, labs = (
        tables[name] for name in ("patients", "encounters", "labs")
    )
    for table, key in KEYS.items():
        frame = tables[table]
        if frame.is_empty() or frame[key].null_count():
            raise ValueError(f"{table} is empty or has missing {key}.")
        if table != "labs" and frame[key].n_unique() != frame.height:
            raise ValueError(f"Duplicate {key} in {table}.")
    if visits.join(patients, on="patient_id", how="anti").height:
        raise ValueError("Encounter references an unknown patient.")
    if visits.filter(
        pl.col("started_at").is_null()
        | (pl.col("started_at").dt.date().dt.month_start() != month)
    ).height:
        raise ValueError("Encounter date is missing or outside its partition.")
    for table in ("diagnoses", "labs", "medication_orders"):
        if tables[table].join(visits.select(LINK), on=LINK, how="anti").height:
            raise ValueError(
                f"{table} has a missing or mismatched encounter/patient link."
            )
    findings = {
        "missing_facility": visits["facility_id"].null_count(),
        "duplicate_lab_keys": labs.height - labs["lab_id"].n_unique(),
        "missing_final_result": labs.filter(
            (pl.col("status") == "final") & pl.col("result_value").is_null()
        ).height,
        "negative_result": labs.filter(pl.col("result_value") < 0).height,
    }
    if any(count != 1 for count in findings.values()):
        raise ValueError(
            f"Expected one of each seeded issue in {month:%Y-%m}. Found {findings}"
        )
    return findings


def read_month(partition: Path, month: date) -> dict[str, int]:
    expected_files = {f"{table}.parquet" for table in KEYS}
    for env in ENVIRONMENTS:
        actual = {p.name for p in (partition / env).glob("*.parquet")}
        if actual != expected_files:
            raise ValueError(
                f"Unexpected or missing Parquet files in {partition / env}: {actual ^ expected_files}"
            )
    for table in KEYS:
        filename = table + ".parquet"
        original = (partition / "dev" / filename).read_bytes()
        for env in ENVIRONMENTS[1:]:
            if (partition / env / filename).read_bytes() != original:
                raise ValueError(f"{month:%Y-%m} {env}/{filename} differs from Dev.")
    tables = {
        name: pl.scan_parquet(
            partition / "dev" / f"{name}.parquet", hive_partitioning=False
        ).collect()
        for name in KEYS
    }
    return audit_tables(tables, month)


def publish(root: Path, month: date) -> None:
    destination = root / month_name(month)
    if destination.exists():
        read_month(destination, month)
        return
    tables = encounter_tables(month)
    audit_tables(tables, month)
    # A rename on the same filesystem exposes all three environments in one operation.
    with TemporaryDirectory(prefix=".building-", dir=root) as temporary:
        batch = Path(temporary) / "batch"
        for env in ENVIRONMENTS:
            (batch / env).mkdir(parents=True)
        for table, frame in tables.items():
            path = batch / "dev" / f"{table}.parquet"
            frame.write_parquet(path, compression="zstd")
            for env in ENVIRONMENTS[1:]:
                shutil.copyfile(path, batch / env / path.name)
        try:
            batch.rename(destination)
        except OSError as exc:
            if exc.errno not in (errno.ENOTEMPTY, errno.EEXIST):
                raise
            read_month(destination, month)


def history(root: Path) -> list[date]:
    months = sorted(
        parse_month(p.name.removeprefix("month=")) for p in root.glob("month=*")
    )
    expected = FIRST_MONTH
    for month in months:
        if month != expected:
            raise ValueError(f"Missing partition {expected:%Y-%m}.")
        expected = next_month(month)
    return months


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT, help="Output directory")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("init", help="Create the first twelve months; safe to repeat")
    append = commands.add_parser(
        "append", help="Add the next month, or verify a replay"
    )
    append.add_argument("month", type=parse_month, metavar="YYYY-MM")
    commands.add_parser(
        "check", help="Check environment parity, links, and expected defects"
    )
    args = parser.parse_args()
    try:
        if args.command == "init":
            args.root.mkdir(parents=True, exist_ok=True)
            month = FIRST_MONTH
            for _ in range(12):
                publish(args.root, month)
                month = next_month(month)
            print(f"Initial 12 months ready in {args.root}")
            return
        months = history(args.root)
        if not months:
            raise ValueError("Initialize the series with init first.")
        if args.command == "append":
            if args.month not in months and args.month != next_month(months[-1]):
                raise ValueError(f"The next month is {next_month(months[-1]):%Y-%m}.")
            publish(args.root, args.month)
            print(f"{args.month:%Y-%m} ready in all three environments.")
        else:
            for month in months:
                findings = read_month(args.root / month_name(month), month)
                print(
                    f"{month:%Y-%m}  "
                    + "  ".join(f"{k}={v}" for k, v in findings.items())
                )
            print(
                f"{len(months)} months checked. Environment copies match and all links resolve."
            )
    except (ValueError, OSError, argparse.ArgumentTypeError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
