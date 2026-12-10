# /// script
# requires-python = ">=3.11"
# dependencies = ["polars==1.27.1"]
# ///
"""Monitor the monthly source feeds for input drift, volume shifts and data quality.

Prints a readable summary by default. Use --json for the full report the Source Data page reads.

    uv run data/feed_monitoring.py prod
    uv run data/feed_monitoring.py prod --reference 2026-06
    uv run data/feed_monitoring.py prod --json > prod-monitoring.json

For a scheduled job, exit with status 2 when the latest month reaches a level, and optionally post
the findings to a Slack-compatible webhook:

    uv run data/feed_monitoring.py prod --fail-on drift --webhook "$MONITORING_WEBHOOK_URL"
"""

import argparse
import json
import math
import re
import sys
import urllib.request
from collections.abc import Callable
from datetime import date, timedelta
from pathlib import Path

import polars as pl
from monthly_encounters import ENVIRONMENTS, KEYS, ROOT, parse_month

# Conventional population stability index bands.
WATCH_PSI = 0.1
DRIFT_PSI = 0.25
# A quality rule is investigated once its share of affected rows exceeds this rate.
QUALITY_TOLERANCE = 0.01
VOLUME_TOLERANCE = 0.25
NUMERIC_BINS = 10
EPSILON = 1e-4

Tables = dict[str, pl.DataFrame]


def psi(reference: dict[str, float], current: dict[str, float]) -> float:
    """Population stability index between two share distributions over named bins."""
    total = 0.0
    for key in reference.keys() | current.keys():
        expected = max(reference.get(key, 0.0), EPSILON)
        actual = max(current.get(key, 0.0), EPSILON)
        total += (actual - expected) * math.log(actual / expected)
    return total


def shares(values: pl.Series) -> dict[str, float]:
    counts = values.cast(pl.String).fill_null("(missing)").value_counts()
    total = counts["count"].sum()
    if not total:
        return {}
    return {str(row[0]): row[1] / total for row in counts.iter_rows()}


def quantile_edges(values: pl.Series) -> list[float]:
    clean = values.drop_nulls()
    if clean.is_empty():
        return []
    qs = [clean.quantile(i / NUMERIC_BINS, "linear") for i in range(1, NUMERIC_BINS)]
    return sorted({float(q) for q in qs if q is not None})


def binned_shares(values: pl.Series, edges: list[float]) -> dict[str, float]:
    clean = values.drop_nulls()
    if clean.is_empty():
        return {}
    index = clean.to_frame("v").select(
        bin=pl.sum_horizontal(*(pl.col("v") > edge for edge in edges))
        if edges
        else pl.lit(0)
    )["bin"]
    return shares(index)


def status(score: float) -> str:
    return "drift" if score >= DRIFT_PSI else "watch" if score >= WATCH_PSI else "stable"


def valid_lab(tables: Tables, test: str) -> pl.Series:
    return tables["labs"].filter(
        (pl.col("test_name") == test)
        & (pl.col("status") == "final")
        & (pl.col("result_value") >= 0)
    )["result_value"]


def encounters_per_patient(tables: Tables) -> pl.Series:
    counts = tables["encounters"].group_by("patient_id").len()["len"]
    return counts.clip(upper_bound=5).cast(pl.String).replace({"5": "5+"})


def coverage(tables: Tables, feed: str) -> pl.Series:
    linked = tables[feed].select("encounter_id").unique()
    return (
        tables["encounters"]
        .join(linked.with_columns(linked=pl.lit(True)), on="encounter_id", how="left")[
            "linked"
        ]
        .fill_null(False)
    )


# key, label, feed, numeric?, extractor
SIGNALS: list[tuple[str, str, str, bool, Callable[[Tables], pl.Series]]] = [
    ("age_years", "Patient age", "patients", True, lambda t: t["patients"]["age_years"]),
    ("chronic_conditions", "Chronic conditions", "patients", False, lambda t: t["patients"]["chronic_conditions"]),
    ("preferred_language", "Preferred language", "patients", False, lambda t: t["patients"]["preferred_language"]),
    ("encounter_type", "Encounter type mix", "encounters", False, lambda t: t["encounters"]["encounter_type"]),
    ("encounters_per_patient", "Visits per active patient", "encounters", False, encounters_per_patient),
    ("facility_id", "Facility mix", "encounters", False, lambda t: t["encounters"]["facility_id"]),
    ("sodium", "Sodium result (mmol/L)", "labs", True, lambda t: valid_lab(t, "sodium")),
    ("hemoglobin", "Hemoglobin result (g/dL)", "labs", True, lambda t: valid_lab(t, "hemoglobin")),
    ("lab_coverage", "Encounters with labs", "labs", False, lambda t: coverage(t, "labs")),
    ("diagnosis_code", "Diagnosis code mix", "diagnoses", False, lambda t: t["diagnoses"]["diagnosis_code"]),
    ("medication", "Medication mix", "medication_orders", False, lambda t: t["medication_orders"]["medication"]),
]


# The champion's input contract (data/cohort.py FEATURES), rebuilt per roster patient as of each month end.
# Visit counts look back over the loaded months, so a month is monitored once 90 days of history exist.
MODEL_HISTORY_DAYS = 90
MODEL_INPUTS: list[tuple[str, str, bool]] = [
    ("age_years", "Age", True),
    ("chronic_conditions", "Chronic conditions", False),
    ("outpatient_visits_90d", "Outpatient visits, 90 days", False),
    ("ed_visits_30d", "ED visits, 30 days", False),
    ("admissions_90d", "Admissions, 90 days", False),
]
WINDOWS = {"outpatient_visits_90d": ("outpatient", 90), "ed_visits_30d": ("emergency", 30), "admissions_90d": ("inpatient", 90)}


def month_end(month: str) -> date:
    first = date.fromisoformat(month + "-01")
    return date(first.year + first.month // 12, first.month % 12 + 1, 1)


def model_inputs(data: dict[str, Tables], month: str) -> pl.DataFrame:
    """One row per roster patient with the champion's features as of the end of the month."""
    end = month_end(month)
    visits = pl.concat([tables["encounters"].select("patient_id", "encounter_type", "started_at") for tables in data.values()])
    counts = [
        visits.filter(
            (pl.col("encounter_type") == kind)
            & (pl.col("started_at") < pl.lit(end).cast(pl.Datetime("us")))
            & (pl.col("started_at") >= pl.lit(end).cast(pl.Datetime("us")) - pl.duration(days=days))
        )
        .group_by("patient_id")
        .len()
        .rename({"len": name})
        for name, (kind, days) in WINDOWS.items()
    ]
    frame = data[month]["patients"].select("patient_id", "age_years", "chronic_conditions")
    for table in counts:
        frame = frame.join(table, on="patient_id", how="left")
    return frame.with_columns(pl.col(name).fill_null(0).cast(pl.Int32) for name in WINDOWS)


def capped(values: pl.Series, top: int = 3) -> pl.Series:
    """Small counts as categories, with the long tail grouped so a rare value does not dominate PSI."""
    return values.clip(upper_bound=top).cast(pl.String).replace({str(top): f"{top}+"})


def window_months(month: str, days: int = MODEL_HISTORY_DAYS) -> list[str]:
    """Every calendar month that the look-back window ending with this month touches."""
    start = month_end(month) - timedelta(days=days)
    current, found = date(start.year, start.month, 1), []
    while current < month_end(month):
        found.append(current.strftime("%Y-%m"))
        current = date(current.year + current.month // 12, current.month % 12 + 1, 1)
    return found


def monitor_model_inputs(data: dict[str, Tables], months: list[str], reference: str) -> dict | None:
    # A month is monitored only when every month in its look-back window was delivered complete.
    # A missing or incomplete partition would otherwise undercount visits and look like drift.
    ready = [m for m in months if all(w in data for w in window_months(m))]
    # The baseline is the reference month or the first checkable month after it, never an earlier one.
    base_month = next((m for m in ready if m >= reference), None)
    if base_month is None:
        return None
    frames = {month: model_inputs(data, month) for month in ready}
    features = []
    for key, label, numeric in MODEL_INPUTS:
        base_values = frames[base_month][key]
        edges = quantile_edges(base_values) if numeric else []
        to_shares = (lambda v: binned_shares(v, edges)) if numeric else (lambda v: shares(capped(v)))
        expected = to_shares(base_values)
        values = []
        for month in ready:
            current = frames[month][key]
            score = round(psi(expected, to_shares(current)), 4)
            values.append({"month": month, "psi": score, "status": status(score), "mean": round(float(current.mean() or 0), 4)})
        features.append({"key": key, "label": label, "values": values})
    latest = {f["label"]: f["values"][-1]["status"] for f in features}
    drifted = [label for label, state in latest.items() if state == "drift"]
    watch = [label for label, state in latest.items() if state == "watch"]
    return {
        "reference": base_month,
        "months": ready,
        "features": features,
        "summary": {
            "month": ready[-1],
            "status": "drift" if drifted else "watch" if watch else "stable",
            "drifted": drifted,
            "watch": watch,
        },
    }


def quality(tables: Tables) -> list[dict]:
    visits, labs = tables["encounters"], tables["labs"]
    final = labs.filter(pl.col("status") == "final")
    rules = [
        ("missing_facility", "Encounters without a facility", visits["facility_id"].null_count(), visits.height),
        ("duplicate_lab_keys", "Duplicate lab rows", labs.height - labs["lab_id"].n_unique(), labs.height),
        ("missing_final_result", "Final labs without a result", final["result_value"].null_count(), final.height),
        ("negative_result", "Negative lab values", labs.filter(pl.col("result_value") < 0).height, labs.height),
        ("orphan_encounters", "Encounters for patients missing from the roster",
         visits.join(tables["patients"], on="patient_id", how="anti").height, visits.height),
    ]
    checks = []
    for key, label, count, denominator in rules:
        rate = count / denominator if denominator else 0.0
        checks.append(
            {
                "key": key,
                "label": label,
                "count": count,
                "rows": denominator,
                "rate": rate,
                "status": "investigate" if rate > QUALITY_TOLERANCE else "ok",
            }
        )
    return checks


def load(partition: Path) -> Tables:
    return {name: pl.read_parquet(partition / f"{name}.parquet") for name in KEYS}


def months_for(root: Path, environment: str) -> dict[str, Path]:
    found = {}
    for folder in sorted(root.glob(f"month=*/{environment}")):
        month = folder.parent.name.removeprefix("month=")
        if folder.is_dir() and re.fullmatch(r"[0-9]{4}-(0[1-9]|1[0-2])", month):
            if all((folder / f"{name}.parquet").is_file() for name in KEYS):
                found[month] = folder
    return found


def monitor(root: Path, environment: str, reference: str | None = None) -> dict:
    partitions = months_for(root, environment)
    if not partitions:
        raise LookupError(f"No complete monthly feeds in {environment}.")
    months = list(partitions)
    reference = reference or months[0]
    if reference not in partitions:
        raise KeyError(reference)
    data = {month: load(path) for month, path in partitions.items()}
    baseline = data[reference]

    signals = []
    for key, label, feed, numeric, extract in SIGNALS:
        base_values = extract(baseline)
        edges = quantile_edges(base_values) if numeric else []
        to_shares = (lambda v: binned_shares(v, edges)) if numeric else shares
        expected = to_shares(base_values)
        values = []
        for month in months:
            current = extract(data[month])
            score = round(psi(expected, to_shares(current)), 4)
            entry = {"month": month, "psi": score, "status": status(score)}
            median = current.median() if numeric else None
            if isinstance(median, int | float):
                entry["median"] = round(float(median), 4)
            values.append(entry)
        signals.append(
            {"key": key, "label": label, "feed": feed, "kind": "numeric" if numeric else "categorical", "values": values}
        )

    volume = []
    previous = None
    for month in months:
        tables = data[month]
        rows = {name: tables[name].height for name in KEYS}
        active = tables["encounters"]["patient_id"].n_unique()
        changes = {
            name: (rows[name] - previous[name]) / previous[name] if previous and previous[name] else None
            for name in KEYS
        }
        volume.append(
            {
                "month": month,
                "rows": rows,
                "activePatients": active,
                "change": changes,
                "status": "investigate"
                if any(c is not None and abs(c) > VOLUME_TOLERANCE for c in changes.values())
                else "ok",
            }
        )
        previous = rows

    checks = [{"month": month, "checks": quality(data[month])} for month in months]

    latest = months[-1]
    window = window_months(latest)
    # Whether the champion inputs could be rebuilt for the latest month: checked, held back by a missing
    # month inside its look-back window (gap), or not enough history yet (short).
    model_check = (
        "checked" if all(w in data for w in window) else "gap" if window[0] >= months[0] else "short"
    )
    latest_signals = {s["label"]: s["values"][-1]["status"] for s in signals}
    latest_quality = [c["label"] for c in checks[-1]["checks"] if c["status"] != "ok"]
    drifted = [label for label, state in latest_signals.items() if state == "drift"]
    watch = [label for label, state in latest_signals.items() if state == "watch"]
    # Drifted inputs come first. Volume and quality findings need a look but are not drift.
    overall = (
        "drift" if drifted
        else "investigate" if latest_quality or volume[-1]["status"] != "ok"
        else "watch" if watch
        else "stable"
    )
    return {
        "environment": environment,
        "reference": reference,
        "historyDays": MODEL_HISTORY_DAYS,
        "months": months,
        "thresholds": {
            "watchPsi": WATCH_PSI,
            "driftPsi": DRIFT_PSI,
            "qualityRate": QUALITY_TOLERANCE,
            "volumeChange": VOLUME_TOLERANCE,
        },
        "signals": signals,
        "modelInputs": monitor_model_inputs(data, months, reference),
        "volume": volume,
        "quality": checks,
        "summary": {
            "month": latest,
            "status": overall,
            "drifted": drifted,
            "watch": watch,
            "quality": latest_quality,
            "volume": volume[-1]["status"],
            "modelInputs": model_check,
        },
    }


def month_label(month: str) -> str:
    return date.fromisoformat(month + "-01").strftime("%b %Y")


STATUS = {"stable": "Stable", "watch": "Watch", "investigate": "Investigate", "drift": "Drift"}


def findings(report: dict) -> list[str]:
    summary, limits = report["summary"], report["thresholds"]
    return [
        *(f"{label} drifted" for label in summary["drifted"]),
        *(f"{label} above {limits['qualityRate']:.0%} of rows" for label in summary["quality"]),
        *(
            [f"Row volume changed more than {limits['volumeChange']:.0%} from the previous month"]
            if summary["volume"] == "investigate"
            else []
        ),
        *(f"{label} moved (watch)" for label in summary["watch"]),
    ]


def render(report: dict, *, columns: int = 4) -> str:
    """Terminal summary: the reference month and the latest months, with flagged cells marked."""
    months = report["months"]
    shown = list(dict.fromkeys([report["reference"], *months[-(columns - 1):]]))
    index = {month: months.index(month) for month in shown}
    limits = report["thresholds"]
    labels = [
        *(f"{signal['label']} ({signal['feed']})" for signal in report["signals"]),
        *(check["label"] for check in report["quality"][0]["checks"]),
    ]
    width = max(map(len, labels)) + 2

    def row(label: str, cells: list[str]) -> str:
        return f"  {label:<{width}}" + "".join(f"{cell:>14}" for cell in cells)

    def header(title: str) -> list[str]:
        names = [month_label(m) + ("*" if m == report["reference"] else "") for m in shown]
        return ["", title, row("", names)]

    summary = report["summary"]
    lines = [
        f"{report['environment'].upper()} feed monitoring: {month_label(summary['month'])} "
        f"compared with {month_label(report['reference'])} (* reference)",
        f"Status: {STATUS[summary['status']]}",
        *(f"  - {item}" for item in findings(report) or ["All inputs, volumes and quality rules are within tolerance."]),
    ]
    lines += header(
        f"Input drift, PSI (below {limits['watchPsi']} stable, {limits['watchPsi']}–{limits['driftPsi']} watch ~, "
        f"{limits['driftPsi']} or more drift !)"
    )
    marks = {"stable": "", "watch": " ~", "drift": " !"}
    for signal in report["signals"]:
        cells = []
        for month in shown:
            value = signal["values"][index[month]]
            cells.append(f"{value['psi']:.3f}{marks[value['status']]}")
        lines.append(row(f"{signal['label']} ({signal['feed']})", cells))
    model = report.get("modelInputs")
    if model:
        lines += [
            "",
            f"Champion inputs as of each month end, compared with {month_label(model['reference'])}: "
            f"{STATUS[model['summary']['status']]} in {month_label(model['summary']['month'])}",
        ]
        if input_check(report) == "gap":
            lines.append(f"Not checked for {month_label(summary['month'])}: {GAP}.")
        model_months = [m for m in shown if m in model["months"]]
        lines.append(row("", [month_label(m) for m in model_months]))
        for feature in model["features"]:
            by_month = {v["month"]: v for v in feature["values"]}
            lines.append(row(feature["label"], [f"{by_month[m]['psi']:.3f}{marks[by_month[m]['status']]}" for m in model_months]))
    elif input_check(report) == "gap":
        lines += ["", f"Champion inputs: not checked for {month_label(summary['month'])}: {GAP}."]
    else:
        lines += ["", f"Champion inputs: {SHORT}"]
    lines += header(f"Rows, change from previous month (more than {limits['volumeChange']:.0%} !)")
    for feed in KEYS:
        cells = []
        for month in shown:
            entry = report["volume"][index[month]]
            change = entry["change"][feed]
            flagged = change is not None and abs(change) > limits["volumeChange"]
            cells.append(f"{entry['rows'][feed]:,}" + (f" {change:+.0%}" if change is not None else "") + (" !" if flagged else ""))
        lines.append(row(feed.replace("_", " ").capitalize(), cells))
    lines += header(f"Data quality, affected rows (more than {limits['qualityRate']:.0%} of rows !)")
    for position, check in enumerate(report["quality"][0]["checks"]):
        cells = []
        for month in shown:
            result = report["quality"][index[month]]["checks"][position]
            cells.append(f"{result['count']:,}" + (" !" if result["status"] == "investigate" else ""))
        lines.append(row(check["label"], cells))
    lines += ["", f"{len(months)} months available. Add --json for every month and the full report."]
    return "\n".join(lines)


# Levels in order of severity. Investigate covers volume and quality findings.
LEVELS = ["stable", "watch", "investigate", "drift"]
ALERT_EXIT = 2


GAP = f"its {MODEL_HISTORY_DAYS}-day history has a missing month"
SHORT = f"checked once {MODEL_HISTORY_DAYS} days of history exist."


def input_check(report: dict) -> str:
    """checked, gap (a missing month in the latest month's look-back window) or short (too little history)."""
    return report["summary"].get("modelInputs", "checked" if report.get("modelInputs") else "short")


def model_summary(report: dict, features: list[str] | None = None) -> dict | None:
    """Champion input findings, limited to the features a model uses when they are given.

    current is False when the latest feed month could not be checked: the findings then describe an
    earlier month, named in month.
    """
    model = report.get("modelInputs")
    if not model:
        return None
    chosen = [f for f in model["features"] if not features or f["key"] in features]
    if not chosen:
        return None
    latest = {f["label"]: f["values"][-1]["status"] for f in chosen}
    drifted = [label for label, state in latest.items() if state == "drift"]
    watch = [label for label, state in latest.items() if state == "watch"]
    return {
        "status": "drift" if drifted else "watch" if watch else "stable",
        "drifted": drifted,
        "watch": watch,
        "month": model["summary"]["month"],
        "current": model["summary"]["month"] == report["summary"]["month"],
    }


def alert_level(report: dict, features: list[str] | None = None) -> str:
    """The most severe status across the source feeds and the model's own inputs for the latest month.

    Inputs held back by a missing month need a look, whatever an earlier month showed. Too little history
    is expected for a new series and does not raise the level.
    """
    model = model_summary(report, features)
    check = input_check(report)
    states = [
        report["summary"]["status"],
        *(["investigate"] if check == "gap" else []),
        *([model["status"]] if model and model["current"] and check == "checked" else []),
    ]
    return max(states, key=LEVELS.index)


def alert_message(report: dict, features: list[str] | None = None) -> str:
    level = alert_level(report, features)
    model = model_summary(report, features)
    latest = month_label(report["summary"]["month"])
    check = input_check(report)
    when = f" in {month_label(model['month'])}" if model and not model["current"] else ""
    items = [
        *findings(report),
        *([f"Champion inputs not checked for {latest}: {GAP}"] if check == "gap" else []),
        *(f"Champion input {label} drifted{when}" for label in (model["drifted"] if model else [])),
        *(f"Champion input {label} moved (watch){when}" for label in (model["watch"] if model else [])),
    ]
    head = (
        f"{report['environment'].upper()} feed monitoring, {latest}: "
        f"{STATUS[level]}"
    )
    lines = [head, *(f"• {item}" for item in items or ["All inputs, volumes and quality rules are within tolerance."])]
    # Too little history is expected for a new series: say so without reading as a finding.
    return "\n".join([*lines, *([f"Champion inputs are {SHORT}"] if check == "short" else [])])


def post_webhook(url: str, report: dict, features: list[str] | None = None) -> None:
    """Post a Slack-compatible message with the level and the summary for other receivers."""
    body = json.dumps(
        {"text": alert_message(report, features), "level": alert_level(report, features), "summary": report["summary"],
         "modelInputs": model_summary(report, features)}
    ).encode()
    request = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(request, timeout=15) as response:
        if response.status >= 300:
            raise OSError(f"Webhook returned HTTP {response.status}.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("environment", choices=ENVIRONMENTS)
    parser.add_argument("--reference", type=parse_month, help="Reference month (YYYY-MM); defaults to the first month")
    parser.add_argument("--json", action="store_true", help="Print the full JSON report")
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument(
        "--fail-on", choices=LEVELS[1:], help=f"Exit with status {ALERT_EXIT} when the latest month reaches this level"
    )
    parser.add_argument(
        "--features",
        type=lambda value: [part.strip() for part in value.split(",") if part.strip()],
        help="Comma-separated model features to judge for alerts, such as age_years,ed_visits_30d (default: all monitored)",
    )
    parser.add_argument("--webhook", help="Post the findings to this URL when the latest month reaches --fail-on, or always without it")
    args = parser.parse_args()
    known = [key for key, _, _ in MODEL_INPUTS]
    unknown = [name for name in args.features or [] if name not in known]
    if unknown:
        # A misspelled name would otherwise match nothing and silently turn off champion input alerts.
        parser.error(f"unknown --features {', '.join(unknown)}; choose from {', '.join(known)}")
    try:
        report = monitor(
            args.root,
            args.environment,
            args.reference.strftime("%Y-%m") if args.reference else None,
        )
    except KeyError:
        parser.exit(3, "Unknown reference month.\n")
    except LookupError as exc:
        parser.exit(3, f"{exc}\n")
    print(json.dumps(report) if args.json else render(report))
    alerting = args.fail_on is not None and LEVELS.index(alert_level(report, args.features)) >= LEVELS.index(args.fail_on)
    if args.webhook and (alerting or args.fail_on is None):
        try:
            post_webhook(args.webhook, report, args.features)
        except OSError as exc:
            parser.exit(4, f"Could not post to the webhook: {exc}\n")
    if alerting:
        print(f"Alert: {STATUS[alert_level(report, args.features)]} reaches --fail-on {args.fail_on}.", file=sys.stderr)
        sys.exit(ALERT_EXIT)
