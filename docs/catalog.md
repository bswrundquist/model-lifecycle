# Workbench authority and central catalog

The coordinator and API use [the same store contract](../server/catalog/types.ts). Local development opens an isolated SQLite database. Cloud processes use a single Firestore Native database and one central BigQuery dataset. [Provision or attach resources](../infra/workbench/README.md) before the first cloud request.

## What decides state

The [live quality checks](workbench/quality.md) record the independent Firestore and BigQuery exercise. Run `python3 infra/workbench/check-live-catalog.py --project PROJECT` only in a project authorized for temporary database and dataset creation. This command creates a unique pair, checks a competing champion decision, 20 concurrent models, scoped pagination, duplicates, conflicts and delayed delivery, and removes that pair. Use the existing dashboard for ordinary history browsing.

A Firestore transaction reads the expected command, lease, policy and incumbent pins used by a decision. It commits the accepted records and immutable projection envelopes together. Contention can retry the callback, so the coordinator performs IAM requests, object I/O, Vertex submissions and catalog projection outside it. The app rechecks the expected champion revision on acceptance. Only one candidate can consume a given incumbent revision. A frozen, accepted decision is visible immediately through the API. A pending count identifies work still waiting for catalog verification.

The transaction adapter buffers writes until it has finished all reads. A scope cannot change on an existing record. Each changed entity receives an increasing revision. Generated IDs are hashes of the kind, entity ID and revision. An explicit replay ID must match the complete original actor, action, scope, entity and payload. A differing replay writes a quarantine record and aborts the entire decision. Firestore stores JSON strings to retain exact identifiers and meaningful nulls. The adapter caps a document at 800 KiB and a transaction at 240 records and 8 MiB. Larger evidence belongs in authorized object storage.

| Operational path | Purpose |
| --- | --- |
| `wb_entities_v1/{kind-hash}/records/{id-hash}` | Authoritative record by kind and ID. Separate sortable fields support scoped pagination. |
| `wb_outbox_v1/{event-hash}` | Retained, metadata-policy-filtered envelope and pending indexes. Only the delivery bookkeeping changes. |
| `wb_conflicts_v1/{conflict-hash}` | Event ID, original scope, expected and observed hashes and detection time. No conflicting payload is trusted. |

The work index contains only active operations. It orders the later of the retry deadline and lease expiry, then the work ID. The worker rechecks the record transactionally before claiming it. Cloud uses a Firestore single-field range index. SQLite uses an indexed expression and an explicit writer lock across processes. A worker that stops after a transaction leaves either a pending outbox item or an expiring lease. Use the recorded external job when recovering submission.

[Firestore's transaction guidance](https://firebase.google.com/docs/firestore/manage-data/transactions) explains retries and read ordering. [BigQuery key declarations](https://cloud.google.com/bigquery/docs/primary-foreign-keys) do not enforce uniqueness. [BigQuery transaction isolation](https://cloud.google.com/bigquery/docs/transactions) does not turn concurrent append-only decisions into a champion lock.

## Dashboard refreshes across containers

The first authorized `GET /api/wb/state` returns a snapshot and an opaque cursor. Subsequent requests pass `?since=CURSOR`. A reply with `partial: true` contains the current synchronization counts, the new cursor and whole changed records. The [client](../src/workbench/updates.ts) replaces rows by ID, including cleared fields. A full reply replaces the entire view. The browser keeps the cursor in memory, skips hidden tabs and refreshes on return. Old clients can still omit the cursor.

The [operational journal](../server/catalog/changes.ts) lives under the private entity kind `_dashboard_v1`. It retains up to 64 change references on each of four shards selected by record ID. A write touches only its affected shards in the same transaction as the original record. A settings import records one reset marker. Lease churn, projection acknowledgements, audit reads and identical event replays leave the journal alone. It stores no training payloads and creates no catalog events. Its only function is to identify which authorized records the API should reread.

Any API replica can serve the next request. The [server](../server/workbench/dashboard.ts) captures the cursor before reading the snapshot, so a simultaneous write may be included again on refresh. The server checks the actor and permissions on every request, and checks the actual scope of each returned record. An identity, grant, defaults or registration change, an invalid position or a rolled-off reference triggers a fresh view. A cold load pages through authorized runs, champions, datasets and bindings using the model and environment indexes. Scoped users receive only the corresponding models, profiles and integrations, including pipelines referenced by their historical runs. Preflight enforces this same access rule when selecting an alternative pipeline. Promotion still uses the pinned recipe from an authorized source run. Roll out the writer change to all workers and API replicas before relying on incremental reads. Reload open tabs once after a mixed-version rollout.

An idle refresh reads at most four journal documents plus synchronization aggregates for the caller's scopes. The server removes redundant grants and groups the remaining scopes in batches of up to 30 under the [Firestore query limit](https://firebase.google.com/docs/firestore/query-data/queries#array-contains-any). When model and environment wildcards overlap across batches, the server subtracts intersections in the same read-only database snapshot. This counts each authorized event once, including history without a current binding and events scoped only to a model or profile. Synchronization counts update independently of run changes. The worker also samples global counts and the oldest pending timestamp for [operator alerts](../infra/workbench/MONITORING.md).

## What the catalog records

The worker projects approved records to `wb_raw_v1`, a day-partitioned table clustered by kind, model, environment and entity. It checks existing IDs, appends missing records in bounded batches and checks visibility and digest before acknowledging the outbox. If the only raw copy has a different valid digest, the worker also appends the authority's version so the conflicting event disappears from canonical results. Reconciliation leaves clean, previously acknowledged outbox records untouched and retains the original time of conflict detection. An ambiguous response leaves the affected records retryable. Two projectors can append identical raw deliveries. The [streaming API](https://cloud.google.com/bigquery/docs/streaming-data-into-bigquery) acknowledgement and insert ID are never the uniqueness mechanism.

| View | Reading contract |
| --- | --- |
| `wb_integrity_v1` | Validates the SHA-256 over exact UTF-8 JSON, typed identity, scope and revision. Detects conflicting event IDs and revision collisions across deliveries. |
| `wb_conflicts_v1` | Lists conflicting or invalid raw deliveries with reasons. |
| `wb_canonical_v1` | One verified row per event. Excludes every variant of a conflict. |
| `wb_current_v1` | Current verified record by committed entity revision. An invalid latest revision cannot promote an older record into its place. |
| `wb_models_v1`, `wb_profiles_v1`, `wb_bindings_v1`, `wb_integrations_v1`, `wb_datasets_v1` | Versioned registration history. |
| `wb_runs_v1`, `wb_attempts_v1`, `wb_versions_v1`, `wb_commands_v1`, `wb_promotions_v1` | Execution, lineage, pins and selected model. |
| `wb_bases_v1`, `wb_splits_v1`, `wb_metrics_v1`, `wb_comparisons_v1`, `wb_baselines_v1` | Evaluation basis, actual producer roles, candidate and pipeline metrics, direction and each comparison. |
| `wb_champions_v1`, `wb_approvals_v1`, `wb_artifacts_v1`, `wb_handoffs_v1`, `wb_audit_v1`, `wb_migrations_v1` | Decisions, inventory, artifact access, issuance and legacy evidence. |

Filter a typed history view with `revision = latest_revision` to select current records. Every canonical event contains the original approved metadata string. Numeric report columns use safe casts. Sensitive free text defaults to suppressed and the cloud cohort minimum defaults to 10. The deployment owner can configure `WB_STORE.metadata.minGroupSize` and `allowFreeText`. The projection masks small or unknown cohort measurements, including rare binary complements, comparator evidence and low exclusion counts. Operational review reasons are separately governed by the gateway policy. An updated policy applies to new envelopes. Review historical exposure before broadening access.

Only the application identities receive catalog access in the supplied infrastructure. Keep raw tables, views, backups and Firestore unavailable to end users. The API authorizes the requested model and environment before a history read. Direct analyst access requires a separately governed authorized view or row policy that implements the organization's access model. Avoid project-wide reader grants that bypass the application. Ordinary metadata contains references to reports, fixtures, predictions and bundles. The payloads remain under destination IAM.

The history API uses parameterized filters, a stable descending timestamp and event-ID cursor, and an exclusive upper time bound. It accepts `model`, `environment`, `kind`, `id`, `since`, `until`, `limit` and `cursor` on `GET /api/wb/history`. The query job is charged to `queryProject` and reads the explicitly qualified central dataset. The default per-query cap is 1 GiB. Global deduplication can require scanning more than one partition. Review dry-run bytes before raising the cap. Large installations should monitor query cost and projection latency.

## Recovery

1. Inspect the workbench synchronization indicator and worker logs. Check `WB_STORE`, worker IAM, query cap and dataset location. The API cannot infer catalog success from an operational commit.
2. With coordinator credentials, run the bounded command below. Repeat from the last non-null cursor until it returns null. A missing projected record is replayed from its original outbox envelope. Reconciliation leaves identical deliveries alone.
3. Investigate quarantines in the conflict view and Firestore collection. Compare the ID and hashes with the original decision. Restrict unauthorized writers, preserve evidence and repair the catalog through an approved recovery process. The adapter never overwrites a conflicting record or changes the champion to resolve a catalog defect.
4. Back up the central authority with Firestore point-in-time recovery and the organization's export policy. Retain the outbox for reconstruction. Use SQLite's online backup API for local history including committed WAL changes.

```sh
node --import tsx server/catalog/reconcile.ts --limit 50 --pages 10
node --import tsx server/catalog/reconcile.ts --cursor "$LAST_CURSOR" --limit 50 --pages 10
```

For a local test set `WB_STORE` to JSON with `kind` equal to `sqlite` and `path` equal to the absolute test database path. A nonzero exit distinguishes an API error or a conflict. Treat database credentials and exported history as restricted operational data.

## Verification

Run from the application directory after `npm ci`. The emulator command requires Java 21, Python 3 and curl. It verifies the pinned [Firebase emulator release digest](https://github.com/firebase/firebase-tools/blob/master/src/emulator/downloadableEmulatorInfo.json) and binds to loopback. Set `FIRESTORE_JAR` to reuse that exact local JAR. The same concurrency, replay, scope, indexed queue and lease tests exercise SQLite and the Firestore emulator.

```sh
node --import tsx --test server/catalog/catalog.test.ts
bash server/catalog/emulator.sh
bash infra/workbench/check.sh
```

The following checks exercise the BigQuery planner and a read-only synthetic query. The first compiles all catalog views over a typed empty relation. The second constructs inline metadata events for duplicates, contradictory hashes, delayed revisions, comparison rows, nullable metrics, role counts and exact generation strings. Neither command creates persistent tables.

```sh
python3 bigquery/workbench/schema.py --probe |
  bq --project_id="$QUERY_PROJECT" --location="$CATALOG_LOCATION" query \
    --dry_run --use_legacy_sql=false --maximum_bytes_billed=1073741824
python3 bigquery/workbench/synthetic_select.py |
  bq --project_id="$QUERY_PROJECT" --location="$CATALOG_LOCATION" query \
    --use_legacy_sql=false --maximum_bytes_billed=1073741824 --format=prettyjson
```

For the real write test use a **disposable, isolated test catalog and Firestore database** with no other active coordinator. The test retains synthetic records, duplicate raw deliveries and an intentional conflicting audit event. It opens separate clients, closes one before projection, checks one accepted champion revision, replays older evidence and verifies quarantine in both systems. It never deletes records. The target identifies the exact Firestore project, database, catalog project and dataset.

```sh
export WB_STORE="$(terraform -chdir=infra/workbench output -json store)"
export WB_CATALOG_TEST_TARGET="FIRESTORE_PROJECT/DATABASE:CATALOG_PROJECT.DATASET"
node --import tsx server/catalog/live.ts
```

A passing emulator suite establishes the adapter's local behavior. A real SQL expression test establishes the behavior of those expressions. The live write test additionally requires authorized identities, deployed tables, operating Firestore transactions and BigQuery streaming visibility.
