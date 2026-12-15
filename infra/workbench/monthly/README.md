# Monthly synthetic encounters in Dev

[Open Monthly feeds](http://127.0.0.1:4380/#/workbench/source?model=admission&environment=dev&id=encounters&filter=monthly&month=2026-11&feed=encounters) from an authenticated dashboard started by `npm start`. The registered Dev models are admission, state and utilization. Each uses its own binding to authorize the synthetic publisher. The independent monthly aggregate cannot be selected as training data.

The [monthly generation code](../../../data/monthly_encounters.py) and [monitor](../../../data/feed_monitoring.py) run in a temporary Cloud Run job under the test publisher identity. Only the allowlisted generator sources and a synthetic destination descriptor go to Cloud Build. No local Parquet or patient records are uploaded. The job constructs and checks the five tables with the existing patient, encounter and quality rules, then publishes Parquet objects first and the aggregate last. An interruption cannot expose a report that references incomplete files.

## Installed delivery

Cloud Build `70e495cc-d39c-4f1b-b835-6ab0fb779f0a` built the publisher and checked its output without network access. The 12 months from December 2025 through November 2026 contain 60 objects. November had 592 patients on the roster, 489 with visits and 1,071 encounters. The four intentional issues each occurred once per month. These synthetic defects are part of the exercise.

| Item | Recorded value |
| --- | --- |
| Report | `gs://ml-lifecycle-dev-wb-synthetic/approved/synthetic/dev/encounters-v1/through-2026-11.json#1797199909117011` |
| SHA-256 | `b0a5056527f7e27770603b3d371ecc254180af1b83be138dd80763409e1cc6c5` |
| Original execution | `lifecycle-monthly-26f4e144b7-jclhk` |
| Retry | `lifecycle-monthly-8f52205b84-j2ldz` |

Both jobs were removed after successful execution. The second used create-only writes. It compared all existing bytes to the generated digests under generation preconditions. It returned the original aggregate generation and SHA-256. The API checks this registered aggregate on each inspection. Individual Parquet file pins in the display come from the publisher. The API never serves Parquet rows. See the [saved generation checks](../../../docs/workbench/evidence/quality-cloud-checks.json) and [export schema](../../../public/contracts/workbench/monthly-report-v1.schema.json).

## Reproduce or add a month

This example is restricted to the dedicated synthetic Dev route in the [central configuration](../central.tfvars.json). A fresh installation without this delivery should omit `monthly_reports` until its test publisher has finished. Existing approved datasets remain under the external team's control. No additional identity grants or local dataset scan are required. Build and publish incur cloud charges. Use the current digest for a retry or an append.

```sh
p=infra/workbench/monthly/publisher.py
python3 "$p" check
digest=sha256:b08bdaca14b38c8c412144afdc3ff234aafd202ce3b391290bb54579ecbc4995
python3 "$p" publish --digest "$digest" --through 2026-11
```

For a new version of the generator use `python3 "$p" build` and review its immutable image digest. The routine accepts a final month from December 2025 through December 2029. For a new delivery advance the final month once. An existing object with different bytes is a conflict. Preserve the original generation, investigate the generator or dependencies and select a separate versioned publication if the contract changed.

If Cloud Logging takes longer than the bounded wait, retrieve the original job’s receipt without another publication. The command searches the last seven days by the exact job name.

```sh
python3 "$p" receipt --job lifecycle-monthly-26f4e144b7 --through 2026-11
```

Review the report generation, digest, size, month and feed counts. Update only the matching `monthly_reports` entry. Follow the [existing service release procedure](../CENTRAL.md#current-verification) using both variable files. Inspect the plan for an API descriptor change only when the image is unchanged. Run `npm run wb:monthly` after deployment. A stale report digest returns 409 and requires refreshing Source Data. Missing access, missing objects and invalid report contracts have separate errors.

Ordinary dashboard reads are limited to a registered model, environment, report ID and digest. The evaluator identity must match an approved binding in the same data project and bucket. The API rejects caller-supplied object locations, mismatched generations, additional fields and oversized reports. The export contains the full aggregate including per-file string generations. Source Data is independent from a model's champion and does not change data eligibility.
