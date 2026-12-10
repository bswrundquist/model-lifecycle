# Model Lifecycle

## Monthly synthetic encounter data

Run the following commands from the app directory. To add a month, find the latest local Parquet partition and choose the calendar month immediately after it.

```sh
ls -d data/monthly_encounters/month=* | tail -1
```

For example, if the latest partition is `month=2026-11`, run both commands in order.

```sh
uv run data/monthly_encounters.py append 2026-12
uv run data/monthly_encounters.py check
```

The generator writes matching Dev, QA, and Prod files in one run. Retrying the same month verifies the existing delivery. To create the initial December 2025 through November 2026 series in a fresh checkout, run `uv run data/monthly_encounters.py init`, then run `check`.

Keep patient IDs stable across months. Join the monthly roster by month and `patient_id`, and join diagnoses, labs, and medication orders to encounters by `(patient_id, encounter_id)`. Patients can skip months or have visits without any of these details.

The checker expects one missing facility ID, one duplicate lab row, one final lab with a missing result, and one negative lab value per month in each environment. A pending lab can legitimately have a null result. [Table definitions and quality checks](data/README.md#local-monthly-encounter-data)

Open `/source-data/` on the local dev or preview server to browse the standalone catalog. Inside Model Lifecycle, **Source Data** opens the same catalog as a page of the selected model project, so the sidebar stays on that model. The catalog discovers local Parquet feeds and months from disk, displays encounter types for the selected environment and month, and lists published snapshots from the bundled receipts in `public/datasets/`. A newly appended month appears on the next page load. After an append, `uv run data/feed_monitoring.py prod` prints a readable table of input drift, volume and quality for the new month. Add `--json` for the full report that the app reads.
