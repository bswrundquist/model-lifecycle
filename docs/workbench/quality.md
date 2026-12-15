# Workbench quality review

This is the 13 December record. See the [managed training and retraining review](readiness.md) for the subsequent synthetic QA and Production routes and threshold verification.

13 December 2026 • Branch `feat/workbench-quality` based on `72ff0d83cc28a480eebc699def2506b2ff9e3be1`. Healthpipe checkout `76f37e5fb6725a35c55026b2843d281ff7ea704d` is unchanged. Work began with 19 tracked changes and 205 new files. The existing dashboard stays on the Mac, with its private API, worker, operational records and catalog in `foundation-main-42jk`. The live runs use the isolated synthetic Vertex target in `ml-lifecycle-dev`. Additional integration tests execute in network-isolated containers in Cloud Build with simulated cloud transports. The older [acceptance report](acceptance.md) describes the original local qualification.

## Acceptance checklist

- [x] Start from existing user state. Check Cloud Run service and worker readiness. Initial build, 35 application tests, schemas and archived evidence passed. One emulator test is separate.
- [x] Browser and dashboard can coexist in separate sessions. Chrome uses independent private loopback listeners for verification.
- [x] Exercise a real failed submission. Vertex rejected the initial Dev job at image access. No training tasks started. Terraform added the missing repository reader for the Dev custom-code agent. Plan contained exactly one addition.
- [x] Follow the linked retry through Vertex execution, archive verification, evaluation, card and catalog. Test the three registered task types.
- [x] Verify scoped authorizations, command idempotency, projection, approval and recovery invariants. Real provider results and isolated cases are separated below.
- [x] Repair navigation, model switching, responsive tables and accessibility. Initial browser sweep of 68 views found unlabeled narrow selectors and horizontal page overflow in Data and Source Data.
- [x] Check exports, error boundaries, selection retention, registration and permission states.
- [x] Publish an independent monthly synthetic feed in GCP and verify its report bytes and all 60 object generations and lengths.
- [x] Inspect Source Data against the installed monthly report and exercise recovery and the export boundary.
- [x] Run build, regression, infrastructure and live dashboard checks after changes. Retain sanitized evidence.
- [x] Run the combined isolated qualification after timing and recovery changes. Compare the recorded API, browser, handoff and cancellation evidence.
- [ ] Live QA and Prod retraining remains outside the configured Dev route. See [remaining live gates](#remaining-live-gates).

The first run ID was `run-7aec289b-cf88-4a90-88e4-3a811203d96d`. The custom-code service agent is distinct from the Vertex platform agent and training identity. See [Google's service agent list](https://cloud.google.com/iam/docs/service-agents) and [Artifact Registry access control](https://cloud.google.com/artifact-registry/docs/access-control). Both grants are repository-specific. The evaluator and dashboard have no IAM management role.

## Live checkpoints

- Terraform added the missing image reader on `foundation-main-42jk/lifecycle-images` at 20:57 UTC. Linked retry `run-d852101f-62a1-4668-9efc-f28695ffc04f` still encountered the denial. Both failed operations remain inspectable and had zero trainer executions. After access took effect, a fresh attempt trained in `ml-lifecycle-dev`.
- The synthetic binary run `run-9f8f66fb-1054-496f-9a74-ef0d0b44058d` returned ROC AUC 0.7907611755432947 on 546 observations. Chrome opened the card in an isolated viewer and verified the download matched all 3,790,098 original bytes by SHA-256. The first-champion policy allowed selection with no human gate. The Dev champion is revision 1. An independently reloaded handoff passed authoritative verification. Altering its model failed verification.
- Regression `run-cdf5c931-79f9-4df3-bdad-c0cb4ca75345` queued while two other models occupied both regional slots. It started after binary execution finished. RMSE was 2.0711638275024358. Both receipts passed schema and prediction parity checks, including the HTML and JSON downloads.
- Build `1b913f8a-6579-4f76-a94a-08b110c0b318` passed. The reviewed plan updated two image references and granted the submitter `aiplatform.customJobs.get`. Both `lifecycle-api-00004-clc` and `lifecycle-worker-00004-xgl` became ready on digest `sha256:3399832e5d0e6937aa8280ec4dbbaa21356fd5dc590f2ce2b1c634457e7f204f`. Multiclass run `run-37600f0f-fd06-4c78-bfd0-bf2ce0058ed8` continued through coordinator replacement on the original Vertex pipeline and trainer. The worker observed the compute transition from pending to running. The provider reported an internal preparation error during the wait. The same custom job finished training successfully at 21:21:24 UTC.
- The multiclass result was macro F1 0.4281684125985907. The three task types had 93, 89 and 72 verified artifacts for binary, multiclass and regression respectively. The registration pins, pipeline job IDs, actual trainer and renderer steps, metrics, card hashes and split counts are in [the sanitized Vertex and catalog observations](evidence/quality-gcp.json).
- Dev challenger `run-60ceb263-a91c-4eb7-a663-887ee7032951` used a preselected trial budget of 2 instead of the default 3. Native Optuna ran two trials plus two baselines. The request, archive and actual trial counts agree. The app deliberately discarded the first acknowledgment. Repeating the command returned the same operation and changing the body under its key returned 409. The fit tied both the incumbent and previous run on the identical cohort. Zero improvement fell short of the 0.005 margin. The pipeline’s own untuned model scored 0.7908597004841796, separate from the dummy at 0.5. No score was modified.
- Cloud Build `d81d5eeb-0046-4cd6-a1d0-8fbbf610652b` produced `sha256:56adece0ef63fd989fe1fbd1dfd6c37d321b970a576ef222c771ac963df5b3e7`. Revisions `lifecycle-api-00005-v79` and `lifecycle-worker-00005-lwh` both became ready.
- `python3 infra/workbench/check-live-catalog.py --project foundation-main-42jk` used a separate short-lived Firestore database and BigQuery dataset. Two clients competed for one champion revision. Twenty concurrent model updates and pagination under 62 overlapping grants completed. Duplicate payloads replayed safely, delayed revisions could not take over and a conflicting payload was quarantined. Cleanup now refreshes the database ETag after verifying the original UID, following a failed delete with a stale ETag. The test resources were removed. This measures catalog concurrency, not 20 simultaneous trainers.
- `BQ_TEST_PROJECT=foundation-main-42jk BQ_TEST_LOCATION=us-central1 npm run test:bigquery` passed eight worksheet checks. The fixture now provisions its own temporary dataset when no source dataset is configured. The previous default project was unavailable.
- The synthetic monthly publisher ran in Dev as `lifecycle-monthly-26f4e144b7-jclhk` using the existing test publisher identity. The job was removed after publication. The delivery contains 12 months from December 2025 through November 2026. The dashboard uses the aggregate document and publisher-recorded file references. This delivery is separate from the frozen 3,598-row training datasets.
- Cloud Build `82ce665e-f617-4229-be7a-fb7b0ebfc8fb` produced `sha256:518fd201a38e72e72a5e7e2f9b0104f2f10a22f413674ea34305a77e6df077c2`. Terraform changed the two workload images and the API’s Dev report descriptors only. Both revisions `lifecycle-api-00006-c7x` and `lifecycle-worker-00006-srz` became ready. The next plan returned no changes. Cloud preflight verified the default metadata store in the execution region, with the project number returned by Vertex. The desktop app never impersonates the Vertex image-pull agent.
- Retry `lifecycle-monthly-8f52205b84-j2ldz` verified existing file bytes under generation preconditions and recovered the same report generation and digest. Cloud Logging delivery lagged the job’s exit. The publisher now waits for the fixed receipt, with a separate read-only recovery command. Both receipts matched. Compare [the aggregate source bytes](evidence/quality-monthly-source.json) with [the dashboard download](evidence/quality-monthly.json). The [publication guide](../../infra/workbench/monthly/README.md) describes ownership and the append procedure.
- Build `1e410ce3-a312-438c-ba63-7c902203f509` produced `sha256:afe987c0508279a0ff15c2bf856c7d150f0d810b326f177210364b28c4c3c15a`. The reviewed plan updated only the two images. Cloud Run API `lifecycle-api-00007-tm8` and worker pool `lifecycle-worker-00007-m9p` became ready. The subsequent plan had no changes. The Mac launcher serves the corresponding frontend.
- `npm run wb:projection` [reconciled eleven typed views](evidence/quality-projection.json) in `foundation-main-42jk.lifecycle` with the original Dev records. Six attempts, four fitted versions, four bases and primary scores, 20 role records, 16 baseline comparisons, four policy results, 347 artifact references, one current champion and one issuance agreed. The check verifies all four card generations, URIs and digests, the inventory counts and nonmissing pins, and the original handoff digest. It compares score text without display rounding. The 11 parameterized queries each dry-ran at 2,292,410 bytes and ran with the cache off. Those estimates are distinct from billed bytes.

## What changed in the dashboard

Use the [portfolio](http://127.0.0.1:4380/#/workbench/portfolio), [Data](http://127.0.0.1:4380/#/workbench/data), [Source Data](http://127.0.0.1:4380/#/workbench/source) and [Models](http://127.0.0.1:4380/#/workbench/models) from the same sidebar. The portfolio environment filter remains separate from the selected model’s destination. Keyboard search, links, model switching, history filters and clipboard recovery retain context. Reconnecting after an access denial requires a fresh authorized state before showing records.

| Scenario | What the test established |
| --- | --- |
| [Portfolio](../../tests/workbench/evidence/quality-portfolio.png) | Chrome checked 20 routes at 1366×768, 1024×768, 390×844 and 1440×900. All had headings and passed the overflow checks. |
| [Monthly feeds](../../tests/workbench/evidence/quality-monthly.png) · [mobile](../../tests/workbench/evidence/quality-monthly-mobile.png) · [quality and drift](../../tests/workbench/evidence/quality-monthly-checks.png) | Keyboard and link navigation selected the same rows and month. Copy and download matched. An arbitrary URI received 400, a changed digest 409 and an unregistered environment 404. A failed read recovered without a page reload. |
| [Guided binding](../../tests/workbench/evidence/quality-binding.png) | The editor restricts compatible choices, previews field changes and preserves inherited values. Two real API previews at desktop and phone sizes made no changes. The separate isolated suite saved a binding and used it for review. |
| [Runtime review](../../tests/workbench/evidence/quality-timing.png) | A deliberate interruption preserved the form. Only one of four records matched the exact training configuration. Its measured 541.008 seconds supported an optional change from the test deadline of 350 seconds to 812 seconds. Applying it required a fresh review. The resolved hash changed while the native configuration hash and budget stayed fixed. No fit started. |
| [Comparison](../../tests/workbench/evidence/quality-comparison.png) · [mobile](../../tests/workbench/evidence/quality-comparison-mobile.png) · [card](../../tests/workbench/evidence/quality-card.png) | The user can inspect the exact rule, previous result, incumbent, producer baselines and protected notebook card. The pipeline’s average precision and the app’s ROC AUC are distinct. No clinical or serving claim follows from an example card. |
| [Failed attempt](../../tests/workbench/evidence/quality-failed.png) | The original failure is preserved. A link opens the successful retry and its handoff. The pending count in this screenshot was observed during other checks and subsequently drained to zero. |

The [Chrome 158 measurements](evidence/quality-browser.json) include 40 axe scans in the layout matrix and 22 more across interactions, configuration, monthly data and runtime guidance. They reported zero violations under the selected rule sets and zero uncaught page errors. These automated checks do not certify accessibility. Disconnection, lost access, clipboard denial and interrupted reads were deliberately induced in the browser. Catalog history and pagination, configuration previews, model-card downloads and preflight used the private GCP service. A separate active-content fixture tested the sandbox.

## Isolated integration coverage

The [Cloud Build records](evidence/quality-cloud-checks.json) contain the observed test IDs, stages and outcomes. These containers run the application, worker, real training, prediction reloads and notebook rendering on GCP under `--network=none`. They use SQLite for the isolated test authority and simulate GCS and Vertex. This is separate from the Dev deployment above.

| Build | Result |
| --- | --- |
| `5b443600-85ce-4f1a-abfe-030194b81e19` | The browser identified duplicate binding labels after handoff. The selector now identifies the binding and its revision. |
| `e9e6d3ce-5f47-48f2-9840-85e96295b99f` | Both Chromium tests passed in 4.5 minutes. The separate API step failed when the legacy test tried to read an absent Git directory. The overall build failed. |
| `9e2d1e57-1135-42de-9b0e-3fc87a259769` | API suite passed with 13 accepted records and zero pending or quarantined events. The staging script verified the committed legacy graph and components, then passed their source and graph pins to the test. |
| [`da6e8050-6aed-4ae0-b719-a5324f3724a4`](evidence/quality-qualification.json) | Final combined build succeeded. Two Chromium tests passed. The independent API suite completed 11 verified fits and two intentional cancellations, with zero pending or quarantined events. |

The final API pass restarted both processes during `run-968bf4f9-632b-44d5-9575-a4ba51c4cd38` without changing the training claim. The Dev ROC AUC was 0.7907611755432947. On the same observations the weaker recipes scored 0.512421180047292 and 0.6652967008219794. Repeating the full recipe tied the champion and identified exactly one matching historical runtime. The changed-cohort candidate scored 0.7966529080675422 on 530 rows. The previous run was marked incomparable. The incumbent was rescored on those observations and won. The temporal fit used 762 test rows. The legacy fit used 100 and retained its missing-card state.

The browser exercised guided creation of a binding from an unbound model, fresh Dev → QA → Prod training, a failed QA request and recovery, review gates, handoff, 12 validated downloads and cancellation. API checks included restart in flight, destination training with source data and model access removed, incompatible requests, rule changes and rejection of a repeated acceptance. The fixed synthetic feature sets produced a run that beat the previous run and lost to the champion. The suite also covered a tie, grouped temporal training, dedicated execution and artifact ownership, legacy scoring, a damaged report, repair and a fresh evaluation of a frozen incumbent.

To repeat an isolated suite with a configured builder, select `browser`, `api` or `all`. The check-only form validates staging without a build. The test image stays in the builder.

```sh
python3 infra/workbench/cloud-build.py --acceptance all --check
python3 infra/workbench/cloud-build.py --acceptance all
```

Use `node --import tsx workbench/read-qualification.mjs da6e8050-6aed-4ae0-b719-a5324f3724a4` to read the completed build while its logs are retained. Substitute another successful combined build ID when needed. This check reads build status, step results and selected fields from the synthetic records. It never launches jobs. If Cloud Logging delivery is delayed, repeat the read only. The [retained qualification](evidence/quality-qualification.json) preserves the pins and sanitized outcomes independently of log retention.

The earlier clean-start evidence remains intact. `npm run wb:evidence` validates three independent API passes, three browser passes, 45 distinct run IDs, the separate cancellation case, seven compiled entry points and the new records without launching any training. No new training ran on the Mac during this review.

## Reproduce the review

Use the [operator guide](operations.md) for authentication and the [central installation](../../infra/workbench/CENTRAL.md) for release steps. The following checks do not launch any fits. Browser checks still record authorized inspections, and BigQuery checks can incur query charges.

| Command | Observed result |
| --- | --- |
| `npm run build`, `npm run typecheck`, `npm run wb:schemas -- --check` | Passed with Node 26.7.0. Published schemas matched. |
| `npm test` and `npm run wb:test` | 95 classic and 88 workbench tests passed. One emulator-only case skipped. The independent provider concurrency check above used real Firestore and BigQuery. |
| `npm audit --json`, `git diff --check` | No reported dependency vulnerabilities or whitespace errors. A separate scan of changed and untracked text checked credential, launch-link and signed-URL patterns. |
| `npm run wb:viewer` | Isolated active-content fixture passed in Chrome. |
| `npm run wb:desktop`, `npm run wb:quality`, `npm run wb:interactions` | Desktop session, source publication check, training review, layout, keyboard and authorization recovery passed. |
| `npm run wb:bindings`, `npm run wb:monthly`, `npm run wb:timing` | Guided previews, registered monthly report, data export and two real timing reviews passed. |
| `npm run wb:result -- inspect admission --recorded run-9f8f66fb-1054-496f-9a74-ef0d0b44058d` | Passed against the original model version, card bytes, evidence exports, issuance and tampered handoff. |
| `npm run wb:projection` | All 11 views matched the Dev checkpoint. This is a direct read for an authorized catalog operator. A newer champion or changed decision revision can legitimately change the result. |
| `bash infra/workbench/check.sh` and `bash infra/workbench/check-central.sh` | Formatting, validation, nine verifier cases and plan assertions passed. Attach had zero changes. The example provision plan had 267 creates, 276 with optional monitoring. Central plan fixtures had 82 and 90 creates. Those example plans were never applied. |

### Commands that change cloud state

On a **fresh, explicitly configured synthetic Dev route**, create a private directory with `evidence=$(mktemp -d)`. Review first using `npm run wb:dev-check -- review admission "$evidence"`. The next commands describe the billable test sequence used here. Skip submission for an existing fit. A submit records the reviewed identity before sending the command and observes it until completion. If the observer disconnects, use `npm run wb:dev-check -- observe admission "$evidence"`. For a confirmed terminal failure, preserve the first directory and supply its failed run ID as the last argument to `submit` with a new directory. The selection command accepts an eligible first Dev champion and creates its handoff under the synthetic no-approval policy.

```sh
npm run wb:dev-check -- submit admission "$evidence"
npm run wb:dev-check -- submit state "$evidence"
npm run wb:dev-check -- submit utilization "$evidence"
npm run wb:result -- select admission "$evidence"
challenge=$(mktemp -d)
npm run wb:dev-check -- challenge admission "$challenge"
npm run wb:result -- inspect admission "$challenge"
```

The shared-capacity exercise ran the three submissions in parallel with distinct `WB_CHECK_PORT` values. Image-access preflight from the Terraform directory used `terraform output -json verification_plan | python3 verify.py - --image-grants-only`. The four application releases used `python3 infra/workbench/cloud-build.py`, followed by a saved plan with both the central and service override files and application of that exact reviewed plan. The [publisher guide](../../infra/workbench/monthly/README.md) records the separate monthly job and receipt recovery.

### Remaining live gates

Only the configured synthetic Dev route was used for Vertex. QA and Prod have no approved workbench routing in this installation. No IAM grants, data publications, buckets or jobs were added in those two projects. Live multi-environment verification requires a choice of target projects and approved isolated resources. The [live procedure](operations.md) covers the deployment checks. The separate Cloud Build workspaces exercised the promotion and review logic with synthetic data and simulated providers.

The active identity path was the Mac client through IAP using a signed Google user identity. An employer's identity provider, distinct live reviewer accounts, custom networking, customer-managed keys, multi-project training routes beyond the installed central-to-Dev path, live cancellation and provider callback races remain unverified. There were no budget alerts, backup services or serving endpoints added. The results establish behavior on synthetic data only.
