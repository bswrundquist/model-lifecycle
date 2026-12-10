# /// script
# requires-python = ">=3.11"
# dependencies = ["polars==1.27.1", "google-cloud-storage==3.1.0"]
# ///
"""Catch up completed monthly deliveries for the registered Dev observations dataset."""

import json
from datetime import date, timedelta
from pathlib import Path

from cohort import HORIZON
from manage import build_release, ingest, iso_day
from objects import GcsStore
from routing import resolve

HERE = Path(__file__).resolve().parent
DEFINITION = json.loads((HERE / "patient-observations-definition.json").read_text())
DAY = timedelta(days=1)


def month_start(day: date, offset: int) -> date:
    year, month = divmod(day.year * 12 + day.month - 1 + offset, 12)
    return date(year, month + 1, 1)


def advance_month(store, parent, frame, source, through):
    first = month_start(iso_day(parent["snapshot"]["profile"]["end"]), 1)
    last = month_start(first, 1) - DAY
    dates = set(frame["prediction_date"].to_list())
    if dates != {first + DAY * n for n in range(last.day)}:
        raise ValueError(f"Expected one complete delivery for {first:%Y-%m}.")
    if through < last + timedelta(days=HORIZON):
        raise ValueError(
            "The outcome watermark does not cover the last evaluation date."
        )
    start = month_start(first, 1 - DEFINITION["window_months"])
    dataset = ingest(
        store,
        frame,
        [source],
        through,
        parent["dataset"],
        False,
        window=(start, last),
        definition={**DEFINITION, "dataset_key": store.root + "/model_data/"},
    )
    validation = month_start(first, -2)
    gap = timedelta(days=HORIZON + 1)
    policy = {
        **parent["policy"],
        "windows": {
            "training": [
                str(start),
                str(min(month_start(start, 2) - DAY, validation - gap)),
            ],
            "validation": [
                str(validation),
                str(min(month_start(validation, 1) - DAY, first - gap)),
            ],
            "held_out_evaluation": [str(first), str(last)],
        },
    }
    return build_release(store, dataset, policy)


def catch_up(store, parent):
    """Compatibility entry point for existing monthly publishers."""
    from delivery_snapshots import sync

    receipts = []
    while True:
        result = sync(store, parent, len(receipts))
        receipts.extend(result["receipts"])
        if result.get("error"):
            raise ValueError(result["error"])
        if not result["more"]:
            return receipts


if __name__ == "__main__":
    binding = resolve(stage="dev")
    model = "hospitalization-30d"
    store = GcsStore.open(
        root=f"gs://{binding['dataBucket']}/{model}", project=binding["project"]
    )
    registration = binding["horizons"][model]["receipt"]
    parent = {**json.loads(store.get(registration)), "registration": registration}
    print(json.dumps(catch_up(store, parent)))
