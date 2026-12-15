# Implementation and acceptance report

See the [managed training and retraining review](readiness.md) for current routing and threshold verification. The [13 December quality review](quality.md) records the initial Vertex runs, Firestore and BigQuery concurrency exercise, monthly feed and browser regressions. The entries here describe earlier installations.

**GCP cutover update** — The [central installation record](../../infra/workbench/CENTRAL.md) supersedes the original environment status below. The default dashboard runs on the Mac. All operational services run in GCP. The SQLite results below describe the optional sandbox.

**Desktop verification, 13 December 2026.** Cloud Build `1841404f-2b5b-4a43-bc21-be486eab034d` passed. Terraform added the dedicated client and two scoped IAM bindings, then updated the image and Secret Manager policy version 4 on `lifecycle-api-00002-s2r` and `lifecycle-worker-00002-5g6`. Both reported ready. `node --import tsx workbench/check-desktop.mjs` exercised Chrome against the loopback dashboard and live Cloud Run API, checked anonymous denial, permissions, the three synthetic models, BigQuery history and Admission risk Dev review. Routing, identity/storage and 3,598 ordered inputs passed. Vertex runtime permissions and training were outside this review. The check never submits training.

13 December 2026 · Local acceptance passed. Live cloud verification is partial. All fitted results below use synthetic populations. These tests establish software behavior only. They establish no clinical suitability.

## Delivered

The application working tree extends [model-lifecycle at 72ff0d8](https://github.com/bswrundquist/model-lifecycle/commit/72ff0d83cc28a480eebc699def2506b2ff9e3be1). It uses [vertex-ai-pipelines at 76f37e5](https://github.com/bswrundquist/vertex-ai-pipelines/commit/76f37e5fb6725a35c55026b2843d281ff7ea704d) without modifying that checkout. The [gap assessment and decision record](architecture.md) includes both reviewed baselines. No commit, push, live deployment or change to the user's history was made.

- The [React workbench](../screens.md) and [standalone API and coordinator](../../server/workbench) share versioned contracts. The classic application and readers remain available separately. Both promotion paths now resolve existing destination inputs. A missing historical recipe blocks reuse.
- [Resource profiles and bindings](../../server/workbench/config.ts) distinguish the model, execution project, storage owners and central catalog. A review freezes resource origins, data, pipeline, native study settings and effective compiled limits. Decisions bind to the measured candidate, evaluation basis, rule and champion revision.
- One [transactional authority and outbox](../catalog.md) controls acceptance, retries, approvals, champion revisions and issuance. The corporate deployment uses Firestore and projects permitted history into the [BigQuery catalog](../../bigquery/workbench). The local transport uses SQLite. The history API reads the projection and exposes delayed synchronization.
- The [Healthpipe adapter](../runtime.md) runs the trusted compiler, real notebook and fitted predictor in separate processes. The [legacy adapter](../../workbench/legacy.py) retains its own three roles and challenger contract. Only reviewed compatible checkouts and pinned templates qualify. The deployment owner controls the trusted checkout map, identity boundary and IAM.
- [Operator instructions](operations.md) cover gateway JWTs, independent API and worker startup, imports, protected migration backups, failure recovery and bounded cloud tests. [Terraform](../../infra/workbench/README.md) provides separate attach and provision paths. The product ends at an online-verifiable, downloadable handoff.

## Reproduce locally

From the app directory, use Git, npm, Node 22.13 or newer and uv. The verification host used Node 26.7.0, Python 3.12.7 and uv 0.9.27. The first three commands install dependencies, build the app and check retained evidence without training. The last command starts the [local dashboard](http://127.0.0.1:4380/).

```sh
npm ci
npm run wb:setup
npm run wb:evidence
npm run wb:sandbox
```

For empty onboarding use `WB_ROOT="$(mktemp -d)" WB_EMPTY=1 npm run wb:sandbox`. Training starts on request. The harnesses below always choose their own fresh directories. The retained [evidence checker](../../tests/corporate/evidence.ts) checks 45 distinct app run IDs across the six recorded workspaces, seven native entry points, issued digest, model/card pins, review contexts, comparison and download schemas. Authoritative verification of issuance additionally requires the original service.

### Independent clean workspaces

| Pass | API and coordinator | Chrome against the built application |
| --- | --- | --- |
| 1 | [13 records](evidence/pass-1.json) · `npm run wb:accept -- --full` | [Five attempts](evidence/browser-1.json) · `WB_BROWSER_EVIDENCE=tests/workbench/evidence npm run wb:browser` |
| 2 | [Four records](evidence/pass-2.json) · `TMPDIR=/tmp npm run wb:accept -- --supersession` | [Five attempts](evidence/browser-2.json) · `WB_BROWSER_PORT=4390 WB_BROWSER_EVIDENCE=/tmp/wb-browser2 TMPDIR=/tmp npm run wb:browser` |
| 3 | [13 records](evidence/pass-3.json) · `TMPDIR=/tmp npm run wb:accept -- --full --supersession` | [Five attempts](evidence/browser-3.json) · `WB_BROWSER_PORT=4393 WB_BROWSER_EVIDENCE=/tmp/wb-browser3-verified TMPDIR=/tmp npm run wb:browser` |

Each [API pass](../../tests/corporate/accept.ts) killed and restarted both services with a populated store and a fit in progress. The training supervisor retained the same exclusive claim. Each pass withdrew the Dev inputs and fitted archive during QA retraining and verified fresh destination evidence. All three ended with zero pending and zero quarantined catalog events. The two full passes each had 11 verified fits and two deliberate cancellations. The second pass focused on changes to decision context before and after acceptance.

Each [browser pass](../../tests/workbench/acceptance.e2e.ts) used a fresh browser context and persisted backend. A missing QA publication after review caused a real failed attempt. Restoring it and choosing retry created a linked successful fit. Chrome exercised registration, review, comparisons, card access and recovery, approvals, promotion, handoff, verification and copy fallback. The twelve export checks have separate evidence for [workspace 1](evidence/downloads-1.json) and [workspace 3](evidence/downloads-3.json). After correcting the failure labels and input recovery link, the critical workflow passed again with `WB_BROWSER_PORT=4395 WB_BROWSER_EVIDENCE=/tmp/wb-recovery-verified TMPDIR=/tmp npm run wb:browser`. Following the cancellation recovery fix, the expanded critical workflow passed with `WB_BROWSER_PORT=4397 WB_BROWSER_EVIDENCE=/tmp/wb-cancel-confirmed TMPDIR=/tmp npm run wb:browser`. Its [report](../../tests/workbench/evidence/browser-report.json), [downloads](../../tests/workbench/evidence/downloads-report.json) and [screens](../screens.md#browser-acceptance) are separate from the three original passes. A [sixth job](../../tests/workbench/evidence/cancellation-report.json) in that workspace transitioned from running to cancellation requested to confirmed. Its [reloaded page](../../tests/workbench/evidence/13-cancelled.png) offered a new attempt with no failure warning.

### Measured outcomes

In [pass 3](evidence/pass-3.json) the native binary study tuned average precision on development observations. The app assessed the selected model's ROC AUC on the frozen test role. Each environment used a distinct publication, assignment, model version and output location. The scores below describe different populations. They cannot establish improvement across environments.

| Destination | Native search budget | Test rows | ROC AUC | Run |
| --- | ---: | ---: | ---: | --- |
| Dev | 3 | 546 | 0.7907611755432947 | `run-40cb9d62-0656-4929-a42f-eb40628f1d87` |
| QA | 4 | 557 | 0.7843480103852065 | `run-cfe14d7c-d263-4c97-b587-299d8812d397` |
| Prod | 5 | 542 | 0.8170752124112336 | `run-b065edb5-3f68-4811-b69a-5364f269874a` |

On the same Dev test observations the predesigned weak feature set scored 0.512421180047292. The partial set scored 0.6652967008219794, beating that run while losing to the 0.7907611755432947 champion. A repeated full recipe tied. A new Dev population required rescoring the frozen champion. The new candidate scored 0.7966529080675422 and lost on that common basis. The earlier cohort was marked incompatible. No recorded outcome was edited.

The shared multiclass model produced macro F1 of 0.4281684125985907. The dedicated regression route produced RMSE of 2.0711638275024358. Grouped temporal classification produced ROC AUC of 0.7857845406155982. The legacy binary smoke graph produced ROC AUC of 0.9867523083099157, three actual roles and an explicit missing card.

The [QA decision export](evidence/comparison.json) and [Prod handoff](evidence/handoff.json) retain the original evidence. The Prod model version is `7e804c78d48616f5220c67583b7ed8700b8082aa663e0ec73e50d8832ca49d8d`. Its 3,401,496-byte card has SHA-256 `af4ee9da6402e00201a3a4d4a1badb400a964913ef95d169b01eeef77c3fd8f5`. The handoff digest is `08cf5563781e3a5a12af7ef1e64a5caf8e318b6e1a0f3c550e9ce6804cb64817`. The original issuer returned valid and current. It rejected tampering. The exported local paths refer to that temporary workspace. Fitted objects, notebooks, HTML and row-level observations stay there. The [card screenshot](../../tests/workbench/evidence/04-model-card.png) shows a separate browser fit.

## Acceptance checklist

The [local test log](evidence/local-tests.json) retains the suite summaries and individual workbench test outcomes.

| Area | Command or evidence | Outcome |
| --- | --- | --- |
| Build, contracts and reader compatibility | `npm run build`, `npm run typecheck`, `npm run wb:schemas -- --check`, `git diff --check` | Passed. [Published schemas](../../public/contracts/workbench) and [native contracts](../../workbench/runtime/schemas) included. |
| Existing application | `npm test`, `npm run test:python`, `bash workbench/forest-smoke.sh`, `PLAYWRIGHT_CHANNEL=chrome npm run test:browser -- --output=/tmp/wb-classic-acceptance-final` | 95 Node tests, 75 Python tests and 52 browser tests passed. The general Python environment skipped 38 optional forest cases. The separate locked forest run passed 48 tests with 10 deselected. |
| Fresh onboarding, shared and dedicated routing, frozen settings | [API pass 3](evidence/pass-3.json), [empty workspace](../../tests/workbench/evidence/01-empty.png), [review](../../tests/workbench/evidence/02-review.png), [portfolio](../../tests/workbench/evidence/12-laptop.png) | Passed locally. Shared profiles reported impacted models. Historical settings retained their hashes. Dedicated compute and storage ownership differed with a common catalog. |
| Invalid contracts, holdout membership, role conversions, artifact pins and diagnostics | `../vertex-ai-pipelines/.venv/bin/python -m pytest -q workbench/runtime/test_runtime.py` and [schema check](../runtime.md#set-up-the-runtime) | 25 tests passed. Includes rejected leakage, invalid assignments and distinct missing/oversize failures. |
| External and legacy launches, parity, study budgets and compiled resources | [Runtime commands](../runtime.md#exercise-the-adapter-independently), [ten fits on seven graphs](../../workbench/runtime/evidence/acceptance.json), [variation](../../workbench/runtime/evidence/variation.json), [KFP Docker](../../workbench/runtime/evidence/docker.json) | Passed locally. The variation used 3 CPUs, 12 GiB and four trials for horizonless regression. The Docker run used the upstream trainer and renderer with a versioned GCS emulator. It verified 93 artifacts, prediction replay, duplicate staging, historical generations and renderer-only repair. |
| Comparison arithmetic, guardrails, stale reviews and competing decisions | `npm run wb:test`, [tests](../../tests/corporate/contracts.test.ts), [measured comparison](../../tests/workbench/evidence/09-measured-comparison.png) | 30 passed, one Firestore case run separately. Covered minimize/maximize, margins, nulls, ties, nonpositive denominators, first champion, concurrent revision conflict, separation of duties and reauthorization. |
| Duplicate commands, interrupted submissions, callbacks, cancellation, retries and shared limits | [Coordinator tests](../../tests/corporate/contracts.test.ts) and [restart harness](../../tests/corporate/accept.ts) | Passed locally. Simulated Vertex transport exercised lost acknowledgements, identity conflicts, a cached task rejection and a completion race. Actual local processes exercised supervisor recovery and linked retries. |
| Projected history and concurrency | `bash server/catalog/emulator.sh`, [recorded results](../../infra/workbench/verification.json) | Seven passed with SQLite and Firestore emulator 1.22.0. Tested crash before projection, replay, delayed revisions, conflict quarantine, suppression and bounded history. |
| Auth, card viewer, recovery, exports and migration | `npm run wb:test`, `npm run wb:viewer`, [failed run](../../tests/workbench/evidence/06-failed.png), [handoff](../../tests/workbench/evidence/08-handoff.png) | Synthetic signed gateway assertions, revoked users, denied reads, cross-origin rejection, active-content containment, card mutation, authorization, Unicode and generation strings passed. SQLite and browser imports replayed safely, retained backup bytes and flagged conflicting champions. |
| Packaging and infrastructure | `bash workbench/container.sh`, `bash workbench/check-container.sh`, `bash infra/workbench/check.sh` | Unprivileged image booted with four models and seven pipelines and rejected incomplete cloud startup. Terraform 1.15.5 and Google providers 7.46.2 passed format, validate, eight verifier tests, negative cases and configuration import. Attach planned zero changes. Provision planned 263 creates, zero edits or deletes, one authority, one catalog, 26 tables/views and 12 buckets. |

The verified local image is `lifecycle-workbench:local` with manifest list `sha256:c87c29c31db30b47b48ede571925864d0eb1f2a654361775ab8dcbf23cae3486`. It was built and smoke-tested with `WB_IMAGE=lifecycle-workbench:verified` and also tagged locally. Its legacy environment loaded KFP 2.14.6 and Polars 1.27.1. No image was pushed.

Regression fixes included preserving the original comparison for a reapproval after the first champion was accepted, waiting for clipboard feedback, showing explicit downstream states after a failed fit, waking a paused observer when cancellation is requested, and removing the classic missing-recipe fallback. The affected tests and critical browser flow passed after correction.

## Shared coordination and dashboard refresh

The [refresh measurements](evidence/dashboard.json) distinguish lightweight record tests from fitted results. The [dashboard test](../../tests/corporate/dashboard.test.ts) loaded 20 models, 60 bindings and 1,000 run records in SQLite. An idle poll read four journal records, synchronization aggregates and zero runs. Twenty changed runs required 20 run reads. Two changes to the same run required one read. Roles, profile changes, old cursors, projection progress and a write during initial load were tested separately. The Firestore emulator passed the shared transaction contract with 20 simultaneous model updates across two clients. These counts describe application operations. Real Firestore latency and charges were not measured.

- `LC_ALL=C TMPDIR=/tmp npm run wb:accept -- --full --supersession` passed in [a separate workspace](evidence/refresh-restart.json). The original cursor worked after killing and restarting both processes mid-fit. After 93 incremental reads and configuration resets, the 13 run records, champion map, synchronization counts and cursor matched an independent full read. Eleven fits succeeded and two cancellations completed.
- `LC_ALL=C WB_BROWSER_PORT=4398 WB_BROWSER_EVIDENCE=/tmp/wb-dashboard-verified TMPDIR=/tmp npm run wb:browser` passed in Chrome 158. The first instrumentation attempt stopped observing after the original tab closed. The corrected test captured all three champion changes across tabs. The five-run view took 390,646 JSON bytes, and the idle reply took 222. The separate cancellation and reload also passed.
- `npm run wb:test` includes [worker diagnostics](../../tests/corporate/monitor.test.ts), cooldown, recovery, authorization and cursor isolation. `LC_ALL=C bash infra/workbench/check.sh` checked the four worker error routes, exclusion of recovery logs, missing worker probes and database-scoped request errors. The [optional policies](../../infra/workbench/MONITORING.md) kept both attach plans at zero changes. The cross-project provisioning example planned 272 creates with six policies and three additional API enablements. The base plan stayed at 263 creates. No channels were created and no notifications were sent.
- The rebuilt image passed the incremental refresh smoke check. A separate restart of the populated local dashboard preserved the canonical snapshot digest excluding its new cursor. Chrome checked both local routes and the Production handoff. The first load, an expired cursor or a configuration change still requires a fresh snapshot.

## Provider evidence and remaining gates

The [exact provider commands and results](../../infra/workbench/verification.json) include a real BigQuery dry run and a read-only synthetic query in `ml-lifecycle-dev`, `us-central1`. The planner validated the views at zero bytes and the synthetic query returned PASS for revision ordering, duplicates, conflicts, detail views and exact generation strings. Discovery covered `ml-lifecycle-dev`, `ml-lifecycle-qa` and `ml-lifecycle-prod`. Seven private versioned buckets were visible. No cloud resources were created or modified.

The inspected resources had no workbench catalog, enabled Firestore API or qualified Docker image registry. No isolated test installation, approved image digests, gateway or test principals were configured. The provision examples contain inert names and digests. A live apply, real Firestore decisions and persisted BigQuery projection, cross-project IAM and GCS writes, image pulls, Cloud Run, Vertex jobs and quota enforcement, corporate gateway access, network and key grants remain **unverified**. Live Monitoring policies, channel ownership, telemetry, incident creation and notification delivery also remain unverified.

For an authorized installation, follow [attach or provision](../../infra/workbench/README.md), run `python3 infra/workbench/verify.py /tmp/wb-verification.json`, then run the [isolated live catalog test](../catalog.md#verification) with its exact test target. Use `npm run wb:live -- /secure/path/live.json` with [bounded, approved routes](operations.md#bounded-live-verification). These commands require real identities and may incur charges. The catalog write test deliberately retains a conflicting synthetic event.

## Restored navigation and cloud source catalog

On 13 December 2026, Cloud Build `da91e79e-878c-4baf-bd19-4b97da2dedd8` passed. Terraform updated the two workload images in place. The authenticated API revision `lifecycle-api-00003-68r` served the source inspection request. No IAM, database or bucket changes were required.

- `npm run build` and `node --import tsx --test tests/corporate/{source,desktop,gcp}.test.ts` passed. The metadata-only Python test `test_source_catalog_only_reads_ordered_metadata` passed with a simulated two-object manifest and a large generation.
- `node --import tsx workbench/check-desktop.mjs` passed against the live API and Chrome on the Mac. Checked portfolio-wide and model-specific Data, dataset search, registration dialog, saved split deep link, evaluation and model sections, family overview, catalog history, publication inspection and dataset selection. The API rejected an unexpected object URI and a stale revision. The Dev admission publication had 14 columns and two ordered files. Training review verified five assignment roles. No training was submitted and no dataset registration was changed.
- The current cloud installation has three synthetic Dev publications. Historical model versions and run-based evidence views were checked in their empty state. Monthly Parquet feeds and drift reports in the classic application are outside these GCP publications.
