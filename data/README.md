# Patient observations in GCS

The dedicated bucket `ml-lifecycle-shared-model-lifecycle-demo` contains **50,112 synthetic patient-date observations for 576 patients** from May 1 through October 31, 2026. Each of the 184 prediction dates has a Parquet partition. The outcome calendar extends through November 30 to complete the last 30-day label window. [Open the dataset in Cloud Storage](https://console.cloud.google.com/storage/browser/ml-lifecycle-shared-model-lifecycle-demo/hospitalization-30d?project=ml-lifecycle-shared)

## All-cause admission horizons

The 60- and 90-day snapshots use the same synthetic event history and five point-in-time predictors as the 30-day snapshot. Both longer horizons use Thursday prediction dates from January through October 2026 for a roster of 512. The target is any admission on days 1 through the selected horizon. Rows whose complete window extends past November 30 have a null label. Each horizon has its own manifest, saved assignments and model inputs.

The longer horizons share the patient salt and January training, May validation and late August evaluation windows. The gaps allow the full 90-day label to mature before the next partition begins. Each combined split has 872 training rows, 75 validation rows and 81 held-out rows. Rebuild the immutable Dev samples with `uv run data/publish_horizons.py 60` and `uv run data/publish_horizons.py 90`. [60-day receipt](../public/datasets/patient-observations-60d.json) · [90-day receipt](../public/datasets/patient-observations-90d.json)

## What one row means

The unique key is `(patient_id, prediction_date)`. The target `hospitalized_30d` is 1 if the synthetic patient has at least one simulated admission in the interval `(prediction_date, prediction_date + 30 days]`. There are 6,335 positive observations. Several weekly or daily predictions for the same patient can correspond to the same later admission.

| Use | Columns | Contract |
| --- | --- | --- |
| Join key | `patient_id` (string), `prediction_date` (date) | One observation per key. The published sample uses synthetic IDs. |
| Predictors | `age_years`, `chronic_conditions`, `outpatient_visits_90d`, `ed_visits_30d`, `admissions_90d` | Five Int32 columns. Historical counts end the day before prediction. |
| Timing | `feature_cutoff_date`, `label_available_date` | Date columns for verification. In this example a complete label becomes available 30 days after prediction. |
| Outcome | `hospitalized_30d` | Nullable Int8. Unknown outcomes stay null. Only known labels whose horizon has matured can enter a model partition. |

Use the five named predictors as the model input allowlist. Patient identifiers, dates, split membership, future outcomes, and label availability are reserved for joins, auditing, and selection.

## How the paths work

The root is `gs://ml-lifecycle-shared-model-lifecycle-demo/hospitalization-30d`. Each table has its own prefix. Hive partition columns use `key=value` components in a consistent order. The physical observation file contains `prediction_date` and the Hive path exposes `event_date`. [Google Cloud Hive partition layouts](https://docs.cloud.google.com/bigquery/docs/hive-partitioned-queries)

```text
incoming/batch=2026-10/observations.parquet
model_data/event_date=2026-10-01/part-<content-sha256>.parquet
datasets/<snapshot-sha256>/manifest.json
definitions/<policy-sha256>.json
patient_assignments/<content-sha256>.parquet
split_data/assignment_version=<id>/split=training/members.parquet
split_data/assignment_version=<id>/split=validation/members.parquet
split_data/assignment_version=<id>/split=held_out_evaluation/members.parquet
split_data/assignment_version=<id>/split=excluded/members.parquet
assignments/<id>/manifest.json
model_inputs/assignment_version=<id>/split=training/event_month=2026-05-01/part-00000.parquet
model_input_manifests/<id>.json
registrations/<catalog-sha256>.json
receipts/<catalog-sha256>.json
```

**The source table contains the full cohort.** Membership files contain observation keys and an exclusion reason where applicable. They deliberately reference the source rows. Exclusivity applies to roles within the same assignment. A training reader selects one assignment and one role, then joins its exact keys to the pinned source snapshot. Reading every file under `model_data/` would mix roles and could include earlier revisions of a corrected date.

## Which split to use

In **Data**, browse source feeds and their columns first. Open a registered snapshot, import a receipt, or choose **Create GCS snapshot** to name a date range from the published Dev observations. Creation pins the source and its selected Parquet file generations and recomputes the dataset profile. It leaves membership empty. Choose patient percentages, then **Publish split in Dev** to assign eligible visits to patient groups. Choose **Review patient holdout** to see the eligible patient-based assignments and their observed counts. **Use this holdout** pins the selected assignment for future comparisons. The built-in Vertex recipe uses the bound patient-and-time assignment.

For other proportions on the bound Dev snapshot, open **Define different patient percentages**, set the validation and holdout shares, then choose **Publish split in Dev**. The publisher uses the existing patient key and date windows, writes new immutable membership files and checks overlap. Review the resulting counts before activating the new assignment. Custom assignments require a compatible external training pipeline. Reuse a saved rule across months to keep returning patients in the same group.

| Assignment | Rule | Training | Validation | Held-out evaluation | Excluded |
| --- | --- | ---: | ---: | ---: | ---: |
| Patient only | Stable patient ID group, all eligible dates | 35,295 | 7,713 | 7,104 | 0 |
| Time only | Chronological windows, all eligible patients | 16,171 | 8,106 | 9,408 | 16,427 |
| Patient and time | Patient group **and** matching window | 11,428 | 1,222 | 1,340 | 36,122 |

These are **three alternative assignments** over one snapshot. Choose one for an experiment. For future predictions on unseen patients, use `patient_time`. Its training, validation, and held-out evaluation sets have **363, 78, and 80** distinct patients, respectively. All three pairwise patient and observation-key intersections are empty. In the time-only assignment, 512 patients occur in both training and held-out evaluation.

The patient rule hashes the UTF-8 bytes of `salt + NUL + patient_id` with SHA-256, takes the first eight bytes as an unsigned big-endian integer, and reduces it modulo 10,000. Buckets 0–6,999 train, 7,000–8,499 validate, and 8,500–9,999 enter held-out evaluation. These are approximate proportions of unique IDs. Adding IDs leaves every existing patient's assignment stable for the same policy.

| Role | Prediction dates, inclusive | Last label available |
| --- | --- | --- |
| Training | May 1 – June 30 | July 30 |
| Validation | August 1 – August 31 | September 30 |
| Held-out evaluation | October 1 – October 31 | November 30 |

July and September provide time for labels to mature before the following window. The combined policy excludes rows in those gaps and rows whose patient group belongs to a different window. In this release, 16,427 rows fall outside the windows and 19,695 more have a patient/window mismatch. Their keys and reasons remain available for audit.

## Read a partition for training or evaluation

The combined patient-and-time assignment has ready-to-read Parquet under `model_inputs/`. There are two monthly training files, one validation file, and one held-out evaluation file. Each contains its role's observations, the five predictors, and the target. A Vertex component can read the exact files listed for its role in the input manifest. [Published file URIs, generations, checksums, and row counts](registered/model-inputs.json)

To reconstruct a partition from the registered source and membership, run the following from the app directory. The reader verifies the GCS generation and SHA-256 of each referenced object, then checks the join cardinality and label completeness.

```sh
uv run data/manage.py read-split \
  --release public/datasets/patient-observations.json \
  --strategy patient_time --split training \
  --out /tmp/patient-training.parquet
```

Use `validation` for trial selection and `held_out_evaluation` for the champion comparison. Both models in a comparison should use the same snapshot and assignment. The [six-month registration receipt](../public/datasets/patient-observations.json) contains every source object generation, all three assignment references, the feature contract, and the overlap counts.

## Ingest the next batch

1. **Land the delivery.** Save Parquet under a unique `incoming/batch=.../` prefix, or supply a local Parquet file. Match the schema above. Set `--labels-through` to the date through which the upstream outcome feed is complete. New observations can arrive with null outcomes.
2. **Ingest against an explicit parent.** The ingester reads the delivery once at pinned input generations, validates the grain, schema, feature cutoffs, label maturity, and conflicts. It writes immutable daily objects for new or revised dates, reuses untouched objects, and publishes a dataset manifest after verification.
3. **Publish split assignments.** Reapply the saved policy to the new snapshot. The job accounts for every input key exactly once per strategy, reads membership back from GCS, and checks patient overlap, time-window overlap, label cutoffs, and exclusion totals. Use `publish-inputs` to produce feature files for the selected strategy.
4. **Register in the app.** Use **Data → Register Dataset → Published GCS manifest** and choose the emitted receipt. Registration adds metadata and reusable split assignments. A change to the active held-out evaluation is a separate, versioned project policy choice.

### Select specific delivery dates

A pipeline can pass an explicit list of dates under a base GCS folder. Each date resolves to one Hive partition, such as `incoming/event_date=2026-11-03/`. The dates can be nonconsecutive or supplied in any order. For a delivery laid out by day, this example reads November 1 and 3.

```sh
uv run data/manage.py ingest \
  --input gs://ml-lifecycle-shared-model-lifecycle-demo/hospitalization-30d/incoming/ \
  --dates 2026-11-01 2026-11-03 \
  --parent data/registered/may-october.json \
  --labels-through 2026-12-03 --out /tmp/november-snapshot.json
```

Alternatively, pass `--input-list batch-input.json`. The pipeline can produce this file directly. The app also exports it from **Register Dataset → Partition dates → Discover & inspect → Download input list**.

```json
{"base_uri":"gs://ml-lifecycle-shared-model-lifecycle-demo/hospitalization-30d/incoming","dates":["2026-11-01","2026-11-03"]}
```

For custom layouts use `{"paths":["gs://bucket/delivery/day-one.parquet","gs://bucket/delivery/day-three.parquet"]}`. Literal folder paths end in `/`. Append `#GENERATION` to a Parquet object to select a specific version. The ingester resolves all requested inputs before publishing, checks the prediction dates in named Hive partitions, and records actual source object generations and checksums. An empty or missing requested partition fails the batch. The parent snapshot supplies previously registered days. These example November paths describe the expected layout for a new delivery.

This is the incremental command used for the October delivery. Repeating it with the six-month snapshot as the parent returns the same six-month manifest and generation.

```sh
uv run data/manage.py ingest \
  --input gs://ml-lifecycle-shared-model-lifecycle-demo/hospitalization-30d/incoming/batch=2026-10/observations.parquet \
  --parent data/registered/may-september.json \
  --labels-through 2026-11-30 \
  --out /tmp/october-snapshot.json

uv run data/manage.py split \
  --dataset /tmp/october-snapshot.json \
  --policy data/holdout-v1.json \
  --out /tmp/october-registration.json

uv run data/manage.py publish-inputs \
  --release /tmp/october-registration.json --strategy patient_time \
  --out /tmp/october-model-inputs.json
```

For a November delivery, supply its file or batch prefix and use `data/registered/may-october.json` as the parent. Fill pending outcomes later by resending the same keys with completed labels and an updated watermark. Identical keys and values replay safely. A change to populated features or a known outcome requires `--correct` and publishes a new snapshot. The original manifest still resolves to the original rows and labels.

The saved time windows stay fixed. November rows fall outside this policy's time and combined windows. To move a held-out period forward, save a new policy JSON with ordered windows and enough time for labels to mature, then run `split` again. Experiments pin the concrete dataset and assignment versions. Keep their referenced GCS objects for the lifetime of that evidence.

For this small dataset the publisher validates the complete snapshot in memory. Concurrent ingests from one parent produce separate immutable branches. A scheduled linear feed should pass the last accepted receipt as the next parent. Object writes use a create-only generation precondition, and retries verify the existing content. [Google Cloud request preconditions](https://docs.cloud.google.com/storage/docs/request-preconditions)

## Verification

The initial registration has 153 daily files and 512 patients. The October append reused all 153 original file generations, added 31 files and 64 new IDs, and produced the six-month snapshot. The final source files and membership files were read back from GCS. Reconstructing each combined partition from its manifests reproduced the counts above.

These commands run the data and application regression checks.

```sh
uv run --no-project --with polars==1.27.1 --with google-cloud-storage==3.1.0 --with pytest pytest -q data/test_cohort.py
npm test
```

## Local monthly encounter data

The [Parquet series](monthly_encounters/) covers December 2025 through November 2026. Each month contains independent, byte-identical copies in `dev`, `qa`, and `prod`. For example, `data/monthly_encounters/month=2026-11/qa/labs.parquet` holds November's QA lab feed. To read one table for a full year, use a pattern such as `data/monthly_encounters/month=*/qa/labs.parquet`.

| File | Grain | Rows per environment over 12 months | Distinct patients |
| --- | --- | ---: | ---: |
| `patients.parquet` | One roster row per patient per month, including patients without a visit | 6,048 | 592 |
| `encounters.parquet` | One outpatient visit, emergency visit, or inpatient admission per encounter ID | 11,251 | 587 |
| `diagnoses.parquet` | One diagnosis code and position per documented diagnosis | 12,194 | 585 |
| `labs.parquet` | One analyte per lab ID, with a deliberate duplicate in each delivery | 6,553 | 500 |
| `medication_orders.parquet` | One medication order per order ID | 2,849 | 434 |

Join the patient roster on the partition month and `patient_id`. The patient ID persists across months. The simulated age and chronic condition count come from the model cohort. The visit calendar reproduces that cohort's daily events while a patient is on the roster. Newly appearing patients can have earlier history outside this feed. All visit details are in the month the encounter started, including stays that end the following month.

Every column is described in [`source_data.py`](source_data.py) (`TABLES`). The **Source Data** page shows the same data dictionary for each feed, with its key, joins, missing-value counts, an example value and known issues. It also has copy-ready Polars, DuckDB and download examples for the selected environment and month.

Join each detail table to encounters on `(patient_id, encounter_id)`. An encounter can have zero, one, or several details. For encounter-level counts across several feeds, aggregate each detail table to one row per encounter before left-joining it. This preserves visits with no order and avoids multiplying rows when a visit has several diagnoses and labs.

### Quality checks

Each month has four deliberate defects to catch. One encounter lacks a facility ID, one lab row is duplicated, one final lab result has a null numeric value, and one lab has a negative concentration. Each environment also has 317 pending labs over the initial year for which a null result is expected. Preferred language is optional, and patients can be absent from any activity feed in a given month.

Run these commands from the app directory. The checker reads the files, verifies the copies and key relationships, and reports the four defect counts for each month. It exits with an error if any count differs from the expected one per month or if a patient or encounter link fails.

```sh
uv run data/monthly_encounters.py check
uv run data/monthly_encounters.py append 2026-12
```

Use the next calendar month for each subsequent append. December 2026 retains the November roster and adds 16 new IDs. Supplying an existing month verifies the delivery and preserves its files. To reproduce the initial year in another directory, run `uv run data/monthly_encounters.py --root /tmp/encounter-example init`.

### Feed monitoring

Run the monitor to compare each month in one environment with a reference month. It reports the population stability index (PSI) for eleven source signals, the champion's five input features, row volume against the previous month, and the share of rows affected by each quality rule.

```sh
uv run data/feed_monitoring.py prod
uv run data/feed_monitoring.py prod --reference 2026-06
```

The default output is a readable table of the reference month and the latest three months, followed by a one-line status and any findings. Add `--json` for the full report that the app reads.

```sh
uv run data/feed_monitoring.py prod --json | python3 -m json.tool | head -40
```

The reference defaults to the first month. Numeric inputs use the reference month's deciles as bins. Lab values exclude pending, null and negative results so that quality defects do not appear as drift. Thresholds are defined at the top of the script.

| Check | Stable or OK | Watch | Drift or investigate |
| --- | --- | --- | --- |
| Input PSI | Below 0.10 | 0.10 to below 0.25 | 0.25 or above |
| Row volume, month over month | Within ±25% | — | Beyond ±25% |
| Quality rule | Up to 1% of rows | — | Above 1% of rows |

The seeded defects affect fewer than 1% of rows, so they appear as counts without being flagged. The October 2026 roster expansion is flagged as a volume change. The summary covers the latest month. Open **Source Data → Feed monitoring**, or **Monitor** in a project's lifecycle, to see the same report by month.

#### Alerts

Run the monitor on a schedule after each monthly append. `--fail-on` makes it exit with status 2 when the latest month reaches `watch`, `investigate` or `drift`, counting the champion inputs as well as the source signals. `--webhook` posts the findings as JSON with a Slack-compatible `text` field, plus `level`, `summary` and `modelInputs`. With `--fail-on`, it posts only when the alert fires. Without it, every run posts its status. Champion inputs count toward the level for every monitored feature, unless `--features` lists the ones a model uses, such as `--features age_years,ed_visits_30d`. An unknown feature name is an error (exit 2), so a typo cannot silently turn champion input alerts off. When the latest month's 90-day history has a missing month, its champion inputs cannot be checked: the level is at least `investigate`, and findings from the last checked month are named with that month. While a new series has less than 90 days of history, the message says when the champion inputs start without raising the level. `summary.modelInputs` reports `checked`, `gap` or `short`. The project's **Monitor** step applies the same rule using the model's own feature list. Keep the webhook URL in a secret, not in the command.

```sh
uv run data/feed_monitoring.py prod --fail-on drift --webhook "$MONITORING_WEBHOOK_URL"
```

| Exit status | Meaning |
| --- | --- |
| 0 | Below the `--fail-on` level |
| 2 | The latest month reached the `--fail-on` level |
| 3 | No complete monthly feeds, or an unknown reference month |
| 4 | The webhook could not be reached |

For example, as a scheduled GitHub Actions job:

```yaml
on:
  schedule: [{ cron: "0 7 2 * *" }]  # the 2nd of each month, after the delivery
jobs:
  monitor:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: astral-sh/setup-uv@v6
      - run: uv run data/feed_monitoring.py prod --fail-on drift --webhook "$MONITORING_WEBHOOK_URL"
        env:
          MONITORING_WEBHOOK_URL: ${{ secrets.MONITORING_WEBHOOK_URL }}
```

#### Champion inputs

The report also rebuilds the champion's five input features (`age_years`, `chronic_conditions`, `outpatient_visits_90d`, `ed_visits_30d`, `admissions_90d`) for every roster patient as of each month end, using the same definitions as `data/cohort.py`. Visit counts look back across the loaded months, so a month is monitored only when every calendar month its 90-day window touches was delivered complete. A missing or incomplete month holds back the months after it until their windows clear it, rather than showing undercounted visits as drift. The reference is the first such month on or after `--reference`, never an earlier one: when none exists, the section is `null` and the table says the champion inputs were not checked. That only happens when a missing month holds back the latest month, so it counts as a `gap`. Counts are compared as 0, 1, 2 and 3+ so that a rare high count does not dominate the PSI. The JSON report carries this section as `modelInputs`, or `null` when history is too short.

A project's **Overview** shows these features under **Champion inputs in Prod**. After a release it names the deployed Prod-trained model; before one, the Dev champion. Drift in a champion input takes priority in the **Monitor** step. Score drift and realized performance need logged Prod predictions, which this repository does not collect.

## Automatic delivery snapshots

After the first manual registration, the Dev observations dataset can subscribe to completed deliveries. Daily files, weekly batches, monthly batches and irregular backfills use the same protocol. The six-month window controls how much history a snapshot contains. The producer controls when each delivery is complete.

1. Write one or more Parquet files in a unique delivery directory under `gs://ml-lifecycle-shared-model-lifecycle-demo/hospitalization-30d/incoming/batch=<delivery-id>/`.
2. As the final step of the delivering pipeline, run the command below. It pins each file generation and checksum, then writes one immutable `ready.json` beside the files. Use the actual upstream outcome watermark. The example assumes the two named files have already been uploaded.
3. The worker discovers completed markers every minute. It reads only their listed files and publishes a snapshot when rows or their label watermark change. A delivery can cover nonconsecutive dates. Identical retries are safe. Later deliveries can fill previously missing labels. An intentional revision of an existing non-null value uses a fresh delivery ID and `--correct`.

```sh
uv run data/delivery_snapshots.py mark-ready --delivery 2026-11-01-run1 \
  --files part-0.parquet part-1.parquet --labels-through 2026-11-01
```

For a single file named `observations.parquet`, omit `--files`. Existing one-file monthly markers with `generation`, `sha256`, and `labels_through` are also supported. A producer with its own publisher can write the same JSON containing `objects` (an array of URI, generation and SHA-256 references) and `labels_through`.

Run `uv run data/delivery_snapshots.py --watch` for continuous processing even with the browser closed, or invoke the script once after an upstream job. Both require the local machine's GCS credentials. The open workspace also checks every minute when subscribed and catches up on published receipts using a saved cursor. Each immutable `delivery_log/` entry records the processed marker identity. Concurrent workers claim log positions using create-only GCS writes.

The latest prediction date determines the six-month window. A late delivery updates in-window rows without moving the window backwards. Rows older than the current window remain in the original delivery. Pending outcomes can arrive immediately. Split generation excludes unknown labels and records a pending status if any partition lacks eligible observations. The existing champion and active evaluation retain their pinned references. A new date window keeps its dataset definition version.

## Staging a published horizon in another environment

The runtime registry contains one binding per environment and an explicit legacy reader. Relocate an existing synthetic publication from its pinned registration. This preserves its original batch identity, copies parents before children, verifies leaf bytes, and writes immutable destination manifests. A changed physical manifest produces a new dataset or assignment ID.

```sh
uv run data/relocate.py dev
python3 infra/platform/bindings.py
uv run data/check_relocation.py
python3 data/stage_inventory.py --register --output /tmp/staged-inventory.json
```

The population checksum uses UTF-8 JSON Lines, one row per unique patient-day sorted by patient ID and prediction date. Each JSON array contains the patient ID, ISO date, integer target and ordered numeric features. Weights are one. The comparison also checks assignment policy, membership and partition content, exclusions, preprocessing and scoring specification. Actual cloud URIs and object generations remain in each receipt. The data owner must approve a specific source and destination pair before it can authorize a cross-version decision.

[Verified comparisons for all nine staged publications](../infra/migration/populations.json) · [Runbook and operational evidence](../infra/migration/README.md)
