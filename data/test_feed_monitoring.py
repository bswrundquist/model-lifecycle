import json
import subprocess
import sys
from datetime import date
from pathlib import Path

import polars as pl
import pytest
from feed_monitoring import DRIFT_PSI, monitor, psi
from monthly_encounters import ENVIRONMENTS, encounter_tables, month_name

SCRIPT = Path(__file__).with_name("feed_monitoring.py")
MONTHS = [date(2025, 12, 1), date(2026, 1, 1), date(2026, 2, 1)]


def write(root: Path, month: date, tables: dict[str, pl.DataFrame], envs=ENVIRONMENTS):
    for env in envs:
        folder = root / month_name(month) / env
        folder.mkdir(parents=True, exist_ok=True)
        for name, frame in tables.items():
            frame.write_parquet(folder / f"{name}.parquet")


@pytest.fixture(scope="module")
def generated() -> dict[date, dict[str, pl.DataFrame]]:
    return {month: encounter_tables(month) for month in MONTHS}


@pytest.fixture
def series(tmp_path, generated) -> Path:
    for month, tables in generated.items():
        write(tmp_path, month, tables)
    return tmp_path


def test_psi_is_zero_for_identical_and_grows_with_shift():
    base = {"a": 0.5, "b": 0.5}
    assert psi(base, base) == 0
    assert 0 < psi(base, {"a": 0.6, "b": 0.4}) < psi(base, {"a": 0.9, "b": 0.1})
    # A category that disappears or appears is penalized rather than ignored.
    assert psi(base, {"a": 1.0}) > DRIFT_PSI


def test_generated_series_is_stable_against_its_first_month(series):
    report = monitor(series, "prod")
    assert report["reference"] == "2025-12"
    assert report["months"] == ["2025-12", "2026-01", "2026-02"]
    for signal in report["signals"]:
        assert signal["values"][0]["psi"] == 0
        assert all(v["status"] != "drift" for v in signal["values"]), signal["label"]
    # The seeded defects stay within tolerance in every month.
    for month in report["quality"]:
        counts = {c["key"]: c["count"] for c in month["checks"]}
        assert counts["missing_facility"] == counts["duplicate_lab_keys"] == 1
        assert all(c["status"] == "ok" for c in month["checks"])
    assert report["summary"]["status"] in {"stable", "watch"}


def test_shifted_inputs_and_defects_are_flagged_in_the_latest_month(tmp_path, generated):
    for month in MONTHS[:2]:
        write(tmp_path, month, generated[month], envs=["prod"])
    tables = dict(generated[MONTHS[2]])
    tables["patients"] = tables["patients"].with_columns(pl.col("age_years") + 25)
    tables["encounters"] = tables["encounters"].with_columns(
        encounter_type=pl.lit("emergency"),
        facility_id=pl.when(pl.int_range(pl.len()) % 10 == 0).then(None).otherwise(pl.col("facility_id")),
    )
    write(tmp_path, MONTHS[2], tables, envs=["prod"])

    report = monitor(tmp_path, "prod")
    latest = {s["key"]: s["values"][-1] for s in report["signals"]}
    assert latest["age_years"]["status"] == "drift"
    assert latest["encounter_type"]["status"] == "drift"
    assert latest["sodium"]["status"] == "stable"
    facility = next(c for c in report["quality"][-1]["checks"] if c["key"] == "missing_facility")
    assert facility["status"] == "investigate" and facility["rate"] > 0.05
    summary = report["summary"]
    assert summary["status"] == "drift"
    assert {"Patient age", "Encounter type mix"} <= set(summary["drifted"])
    assert "Encounters without a facility" in summary["quality"]


def test_volume_change_is_measured_against_the_previous_month(tmp_path, generated):
    write(tmp_path, MONTHS[0], generated[MONTHS[0]], envs=["dev"])
    halved = {name: frame.head(frame.height // 2) for name, frame in generated[MONTHS[1]].items()}
    halved["patients"] = generated[MONTHS[1]]["patients"]
    write(tmp_path, MONTHS[1], halved, envs=["dev"])
    report = monitor(tmp_path, "dev")
    first, second = report["volume"]
    assert first["change"]["encounters"] is None and first["status"] == "ok"
    assert second["change"]["encounters"] < -0.4
    assert second["status"] == "investigate"
    assert report["summary"]["volume"] == "investigate"


def test_reference_month_can_be_chosen(series):
    report = monitor(series, "qa", "2026-01")
    assert report["reference"] == "2026-01"
    assert all(s["values"][1]["psi"] == 0 for s in report["signals"])


def test_cli_reports_json_and_rejects_unknown_reference(series):
    run = lambda *args: subprocess.run(  # noqa: E731
        [sys.executable, str(SCRIPT), *args, "--root", str(series)], capture_output=True, text=True
    )
    ok = run("dev", "--json")
    assert ok.returncode == 0
    assert json.loads(ok.stdout)["environment"] == "dev"
    readable = run("dev")
    assert readable.returncode == 0
    assert readable.stdout.startswith("DEV feed monitoring: ")
    assert "Status: " in readable.stdout and "Data quality, affected rows" in readable.stdout
    assert run("dev", "--reference", "2024-01").returncode == 3
    assert run("dev", "--reference", "2024-13").returncode == 2


def test_champion_inputs_start_after_90_days_of_history_and_flag_a_shift(tmp_path, generated):
    months = [*MONTHS, date(2026, 3, 1)]
    for month in MONTHS:
        write(tmp_path, month, generated[month], envs=["prod"])
    tables = dict(encounter_tables(months[-1]))
    # Every visit in the latest month becomes an ED visit.
    tables["encounters"] = tables["encounters"].with_columns(encounter_type=pl.lit("emergency"))
    write(tmp_path, months[-1], tables, envs=["prod"])

    model = monitor(tmp_path, "prod")["modelInputs"]
    assert model["reference"] == "2026-02"
    assert model["months"] == ["2026-02", "2026-03"]
    latest = {f["key"]: f["values"][-1] for f in model["features"]}
    assert [f["values"][0]["psi"] for f in model["features"]] == [0] * 5
    assert latest["ed_visits_30d"]["status"] == "drift"
    assert latest["age_years"]["status"] == "stable"
    assert model["summary"]["status"] == "drift"
    assert "ED visits, 30 days" in model["summary"]["drifted"]


def test_champion_inputs_are_omitted_without_enough_history(tmp_path, generated):
    write(tmp_path, MONTHS[0], generated[MONTHS[0]], envs=["dev"])
    assert monitor(tmp_path, "dev")["modelInputs"] is None


def drifted_series(root: Path, generated) -> Path:
    for month in MONTHS[:2]:
        write(root, month, generated[month], envs=["prod"])
    tables = dict(generated[MONTHS[2]])
    tables["patients"] = tables["patients"].with_columns(pl.col("age_years") + 25)
    write(root, MONTHS[2], tables, envs=["prod"])
    return root


def run_cli(root: Path, *args: str):
    return subprocess.run([sys.executable, str(SCRIPT), "prod", *args, "--root", str(root)], capture_output=True, text=True)


def test_fail_on_sets_the_exit_status_for_scheduled_jobs(tmp_path, generated, series):
    drifted = drifted_series(tmp_path / "drifted", generated)
    assert run_cli(series, "--fail-on", "drift").returncode == 0
    failed = run_cli(drifted, "--fail-on", "drift")
    assert failed.returncode == 2
    assert "Alert: Drift" in failed.stderr
    assert "Patient age (patients)" in failed.stdout


def test_webhook_receives_the_findings(tmp_path, generated, series):
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    received: list[dict] = []

    class Receiver(BaseHTTPRequestHandler):
        def do_POST(self):
            received.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_response(200)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Receiver)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}/hook"
    try:
        drifted = drifted_series(tmp_path / "drifted", generated)
        # With --fail-on, a stable month posts nothing.
        assert run_cli(series, "--fail-on", "drift", "--webhook", url).returncode == 0
        assert received == []
        assert run_cli(drifted, "--fail-on", "drift", "--webhook", url).returncode == 2
        assert received[-1]["level"] == "drift"
        assert received[-1]["text"].startswith("PROD feed monitoring, Feb 2026: Drift")
        assert "• Patient age drifted" in received[-1]["text"]
        # Without --fail-on, every run posts its status.
        assert run_cli(series, "--webhook", url).returncode == 0
        assert received[-1]["level"] in {"stable", "watch"}
    finally:
        server.shutdown()
    unreachable = run_cli(series, "--webhook", "http://127.0.0.1:9/hook")
    assert unreachable.returncode == 4
    assert "Could not post to the webhook" in unreachable.stderr


def test_a_missing_month_holds_back_the_months_whose_window_it_falls_in(tmp_path, generated):
    from feed_monitoring import window_months

    assert window_months("2026-02") == ["2025-12", "2026-01", "2026-02"]
    # A 90-day window ending 1 May starts on 31 January, so it touches four months.
    assert window_months("2026-04") == ["2026-01", "2026-02", "2026-03", "2026-04"]
    months = [*MONTHS, date(2026, 3, 1), date(2026, 4, 1), date(2026, 5, 1), date(2026, 6, 1)]
    for month in months:
        if month != date(2026, 3, 1):
            write(tmp_path, month, encounter_tables(month) if month not in generated else generated[month], envs=["prod"])
    # March is incomplete: one table is missing, so the monitor skips the partition.
    write(tmp_path, date(2026, 3, 1), {"patients": encounter_tables(date(2026, 3, 1))["patients"]}, envs=["prod"])

    model = monitor(tmp_path, "prod")["modelInputs"]
    # Feb is ready. The windows for Mar, Apr and May include the missing March. June's window starts
    # on 2 April, so it is ready again.
    assert window_months("2026-06") == ["2026-04", "2026-05", "2026-06"]
    assert model["months"] == ["2026-02", "2026-06"]
    assert model["summary"]["status"] in {"stable", "watch"}


def test_features_limit_alerts_to_the_models_own_inputs(tmp_path, generated):
    months = [*MONTHS, date(2026, 3, 1)]
    for month in MONTHS:
        write(tmp_path, month, generated[month], envs=["prod"])
    tables = dict(encounter_tables(months[-1]))
    tables["encounters"] = tables["encounters"].with_columns(encounter_type=pl.lit("emergency"))
    write(tmp_path, months[-1], tables, envs=["prod"])
    from feed_monitoring import alert_level, model_summary

    report = monitor(tmp_path, "prod")
    assert model_summary(report)["status"] == "drift"
    unaffected = model_summary(report, ["age_years", "chronic_conditions"])
    assert unaffected == {"status": "stable", "drifted": [], "watch": [], "month": "2026-03", "current": True}
    assert model_summary(report, ["not_monitored"]) is None
    # The source feeds themselves still drift (encounter type mix), so the overall level stays honest.
    assert alert_level(report, ["age_years"]) == report["summary"]["status"]


def gap_before_latest(root: Path, generated) -> Path:
    """Dec to Apr in Prod with March incomplete, so April's 90-day window cannot be rebuilt."""
    for month in [*MONTHS, date(2026, 4, 1)]:
        write(root, month, generated.get(month) or encounter_tables(month), envs=["prod"])
    write(root, date(2026, 3, 1), {"patients": encounter_tables(date(2026, 3, 1))["patients"]}, envs=["prod"])
    return root


def test_champion_inputs_from_an_earlier_month_are_not_reported_as_the_latest(tmp_path, generated):
    from feed_monitoring import alert_level, alert_message, model_summary, render

    report = monitor(gap_before_latest(tmp_path, generated), "prod")
    assert report["summary"]["month"] == "2026-04"
    assert report["modelInputs"]["summary"]["month"] == "2026-02"
    model = model_summary(report)
    assert model["current"] is False and model["month"] == "2026-02"
    # Inputs that could not be checked for the latest month need a look, whatever February showed.
    assert alert_level(report, ["age_years"]) in {"investigate", "drift"}
    assert "Champion inputs not checked for Apr 2026" in alert_message(report)
    assert "Not checked for Apr 2026" in render(report)


def test_the_champion_input_baseline_never_moves_before_the_reference(tmp_path, generated):
    from feed_monitoring import alert_level, alert_message, render

    # Only February has a complete window, and it falls before the April reference.
    root = gap_before_latest(tmp_path, generated)
    report = monitor(root, "prod", "2026-04")
    assert report["modelInputs"] is None
    assert report["summary"]["modelInputs"] == "gap"
    assert "Champion inputs: not checked for Apr 2026" in render(report)
    assert "Champion inputs not checked for Apr 2026" in alert_message(report)
    # The missing month still raises the level, so a scheduled job hears about it.
    assert alert_level(report) == "investigate"
    alerted = run_cli(root, "--reference", "2026-04", "--fail-on", "investigate")
    assert alerted.returncode == 2


def test_too_little_history_is_noted_without_raising_the_level(tmp_path, generated):
    from feed_monitoring import alert_level, alert_message, render

    for month in MONTHS[:2]:
        write(tmp_path, month, generated[month], envs=["prod"])
    report = monitor(tmp_path, "prod")
    assert report["modelInputs"] is None
    assert report["summary"]["modelInputs"] == "short"
    assert report["historyDays"] == 90
    assert alert_level(report) == report["summary"]["status"]
    message = alert_message(report)
    assert "Champion inputs are checked once 90 days of history exist." in message
    assert "not checked" not in message
    assert "Champion inputs: checked once 90 days" in render(report)


def test_unknown_features_are_rejected(series):
    misspelled = run_cli(series, "--features", "age_years,ed_visit_30d")
    assert misspelled.returncode == 2
    assert "unknown --features ed_visit_30d" in misspelled.stderr
    assert run_cli(series, "--features", "age_years,ed_visits_30d").returncode == 0
