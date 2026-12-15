# Vertex training and retraining review

Started on 14 December 2026 on branch `feat/workbench-quality` at app `72ff0d83cc28a480eebc699def2506b2ff9e3be1`, with the existing worktree preserved. The external pipeline checkout starts clean at `76f37e5fb6725a35c55026b2843d281ff7ea704d`.

**Verified scope.** The [dashboard](http://127.0.0.1:4380/) connects to the installed cloud services. The [Admission risk chain](#what-the-scores-mean) reached an issued, independently verifiable target handoff. All three destinations use separate synthetic publications in one Vertex project, `ml-lifecycle-dev`. The separate QA and Production projects are unchanged. This run used one operator and no mandatory approval gates. See [limits of this review](#limits-of-this-review) before interpreting these results.

The installed [API and coordinator](evidence/ready-release.json) run in `foundation-main-42jk`. [Open Source Data](http://127.0.0.1:4380/#/workbench/source?model=admission&environment=dev) · [Compare thresholds](http://127.0.0.1:4380/#/workbench/run?model=admission&environment=dev&id=run-9f8f66fb-1054-496f-9a74-ef0d0b44058d&filter=thresholds) · [Inspect Production handoff](http://127.0.0.1:4380/#/workbench/run?model=admission&environment=prod&id=run-c8489845-5655-4e10-9964-0f439a56a70b)

## Starting gaps and decisions

- **Navigation.** Put Source Data in Configuration directly before Pipeline connections. Keep model-specific Data in the upper group.
- **Operating policy.** Healthpipe already records the threshold split, fitted rule and policy tradeoffs. The dashboard had no operating-rule selector. Allow a declared rule in a reviewed request. Automatic cutoffs are selected again by the destination trainer. Keep frozen evidence, including issued handoffs, unchanged.
- **Verification.** Replaying the primary model with its producer scorer leaves the pipeline baselines and metric formulas unchecked. Check saved predictions and metrics independently inside the authorized GCP environment. Keep development and final evaluation separate.
- **Route parity.** Only synthetic Dev was configured. Use the existing synthetic execution project and separate buckets, submissions, evaluators, runners, publications and assignments per test environment. Keep the shared project and region limit of two jobs. No changes to the separate QA or production projects. The synthetic qualification path has no human sign-off. Test mandatory approvals separately with synthetic principals.
- **Scope.** The Mac runs the dashboard. Workbench services, coordination, catalog, model training, scoring and storage stay in GCP. Leave the original Dev champion and its issuance intact.

## Acceptance

- [x] Sidebar ordering, mobile access, deep links and controls
- [x] Exact operating rule, native configuration, review, promotion and handoff
- [x] Independent candidate, internal baseline and dummy checks across all three tasks
- [x] Matched execution capabilities and isolated data and artifact access
- [x] Fresh managed Vertex training, disabled caching, replay and issuance
- [x] Target metrics and decision history reconciled against BigQuery
- [x] Negative cases, isolated browser qualification and operator instructions

### Test results

| Command | Result |
| --- | --- |
| `npm run build`, `npm run wb:schemas -- --check` and `git diff --check` | Passed |
| `npm test` | 95 passed |
| `npm run wb:test` | 98 passed, one optional Firestore emulator check skipped |
| Independent Python metric checks | Eight passed, including tied predictions, undefined metrics, multiclass review, patient coverage and archive mismatch |
| `npm run wb:environments` with `matrix`, `sources`, `history`, `rules` and `revisit` | All nine resource reviews, nine source inspections, four historical Dev jobs, six policy previews, three issuance checks and two repeat destination reviews passed |
| `npm run wb:managed-catalog` | 13 views reconciled twice with matching decision versions |
| Cloud Build full qualification | Three independent passes, each with 13 API run records and two Chromium tests |
| `python3 infra/workbench/cloud-build.py --acceptance browser` | Follow-up after the interruption fix and the report timing correction passed both browser tests, including all twelve downloads |
| `npm run wb:evidence` | Saved evidence verified, including all seven reference entry points and the new installation records |
| Terraform and installation checks | Format and validation passed. Example attach plan had no changes. Provision plans had 267 creates and 276 with optional monitoring. Central examples had 140 and 148 creates. All 13 offline installer and deployment checks passed. |

## What the scores mean

The [frozen comparison](http://127.0.0.1:4380/#/workbench/run?model=admission&environment=dev&id=run-6a08042a-c7a7-40df-8d3c-4da753ba7814) uses the same 546 test rows for both Dev models. The **previous run** and **champion** are distinct recorded runs even though their point estimates and fitted operating points match. Each model is evaluated at its own frozen cutoff. The QA and Production rows are separate first-champion decisions on different populations. Differences between their scores cannot establish improvement over Dev.

| Admission risk | ROC AUC | Frozen cutoff | Test rows | Alerts | True positives | False positives | Misses | Precision | Recall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Dev champion | 0.790761 | 0.144379 | 546 | 474 | 205 | 269 | 9 | 43.2% | 95.8% |
| Dev fixed challenger | 0.790761 | 0.375000 | 546 | 261 | 160 | 101 | 54 | 61.3% | 74.8% |
| QA champion | 0.784348 | 0.257185 | 557 | 350 | 194 | 156 | 39 | 55.4% | 83.3% |
| Production champion | 0.817075 | 0.235059 | 542 | 363 | 203 | 160 | 26 | 55.9% | 88.6% |

ROC AUC measures ranking across cutoffs. A change in alerts alone cannot satisfy a ranking improvement rule. The synthetic admission policy uses a deliberately permissive minimum AUC of 0.2, at least 30 test rows, a verified model card, and an absolute gain of 0.005 over an existing champion. There are no secondary guardrails or required human approvals here. Before real use, the responsible reviewers must replace those test settings with appropriate quality, workload, error, support and approval requirements. The examples provide no evidence of clinical suitability.

The [threshold explorer](http://127.0.0.1:4380/#/workbench/run?model=admission&environment=dev&id=run-9f8f66fb-1054-496f-9a74-ef0d0b44058d&filter=thresholds) uses the separate threshold split. A preview does not update the test metrics, champion, handoff or frozen evidence. **Use rule in new run** opens a draft. A fixed cutoff stays fixed. An automatic rule retains its objective and constraints and selects again during the next training job.

### Development examples

All five previews used the same 359 threshold rows from 120 Dev patients. A positive prediction requires a probability at least as large as the selected cutoff. A limit on the development sample cannot guarantee the same future workload.

| Requested rule | Cutoff | Alerts | False alerts | Misses | Precision | Recall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Maximize F-beta with beta 0.7 | 0.352775 | 195 | 75 | 34 | 61.5% | 77.9% |
| Minimize cost with false alert 2 and miss 9 | 0.144379 | 311 | 161 | 4 | 48.2% | 97.4% |
| Maximize precision with recall at least 82% | 0.314947 | 216 | 89 | 27 | 58.8% | 82.5% |
| Maximize recall with precision at least 65% | 0.416872 | 157 | 54 | 51 | 65.6% | 66.9% |
| Maximize recall with alerts at most 18% | 0.711120 | 63 | 10 | 101 | 84.1% | 34.4% |

The 18% limit yielded 63 alerts, 53 of them true positives. It missed 101 positives. Under the illustrated cost weights, the minimum-cost option had 161 false alerts and four misses. Its cost per row was `(161 × 2 + 4 × 9) / 359 = 0.9972144846796658`. These are illustrative constraints and error weights. [See the underlying values](evidence/ready-browser.json) and [the download format](../runtime.md#verify-a-metric-report-and-review-an-alternative-rule).

- For the multiclass example, a minimum confidence of 0.67 accepted 11 of 359 development observations and referred 348 for review. Its frozen Dev test macro F1 was 0.4281684125985907. The regression example used RMSE and recorded 2.0711638275024358. A regression model has no classification threshold.
- The [independent verifier](../../workbench/runtime/metric_audit.py) replays metric arithmetic from pinned outputs in GCP. It checks the selected model, untuned baseline and dummy with separate definitions, preserving class order, threshold ties and undefined measurements. Numerical reconciliation uses relative tolerance 1e-11 and absolute tolerance 1e-13. Eligibility uses the recorded, unrounded values.
- All 89 recorded candidate interval bounds reproduced with 100 patient-level bootstrap draws each. Interactive replay is bounded at 1,000 draws and 2,000,000 row-draw pairs. For larger jobs the check reports whether bounds were replayed and still checks the point estimates. These intervals do not measure challenger-versus-champion significance.
- The producer notebook's binary comparison uses average precision against its own untuned model. **Performance comparison** shows the workbench decision, including its primary metric and the actual incumbent. “Deployed” in the upstream notebook identifies the producer's selected rule. This app ends at handoff. No prediction endpoint was created.

## Evidence

- [Managed jobs, comparison decisions, issuance and catalog counts](evidence/ready-managed.json) and [live IAM tests](evidence/ready-access.json) record the cloud project, runner and input pins, compiled limits, separate Vertex task IDs, artifact hashes and query job IDs.
- [Browser observations](evidence/ready-browser.json) include exact counts and rates. Chrome inspected 28 views at 390, 1024, 1366 and 1440 pixels. The 112 layout checks and 56 automated accessibility scans found no page errors, overflow or flagged violations. Additional views exercised frozen comparisons down to 320 pixels, recovery, permissions, keyboard search, copy fallback, pagination, the monthly feed, binding edits and deadline review. Automated scans cover the dashboard. The upstream notebook renderer warned about missing alternative text in charts. Keep the accessible numerical summaries available alongside the isolated report.
- [Model overview](../../tests/workbench/evidence/ready-overview.png) · [Source Data](../../tests/workbench/evidence/ready-source.png) · [Mobile navigation](../../tests/workbench/evidence/ready-menu.png) · [Frozen comparison](../../tests/workbench/evidence/ready-frozen.png) · [Narrow comparison](../../tests/workbench/evidence/ready-mobile.png) · [Environment review](../../tests/workbench/evidence/ready-environments.png) · [Production status](../../tests/workbench/evidence/ready-prod.png)
- Open [the Production result](http://127.0.0.1:4380/#/workbench/run?model=admission&environment=prod&id=run-c8489845-5655-4e10-9964-0f439a56a70b). **Open model card** uses the authorized viewer for generation `1797230410715718`, SHA-256 `bf2702fab90aeaf4364864c4c3f6cc2fe2270b3a93daed6ac170ed46a42e4dc7`. The authenticated download matched all 3,767,631 bytes. Issuance digest `e0c7aba65eb804af6477a2e03f7f163aa7bd9e4db8d61061ea78dd49e8b313f7` verifies against the authority. The ledger contains no row-level predictions, rendered notebook, secrets, temporary URLs or fitted bytes.

## Limits of this review

- **Cloud routing.** All nine combinations of three models and three synthetic environments passed preflight. The binary workflow ran on Vertex in all three. Multiclass and regression ran on Vertex in Dev. The temporal and legacy paths used fitted synthetic models inside Cloud Build. The workbench and registry live in `foundation-main-42jk`. All nine bindings share `ml-lifecycle-dev` and `us-central1` for execution, with a combined two-job limit. Each environment has distinct execution identities and storage. A separately billed QA or Production execution project, private networks and customer-managed encryption were outside this test installation.
- **Identity and recovery.** The live checks used Google authentication and service-account IAM. The clean suites covered approval roles, failed attempts, recovery, revocation and cancellation with synthetic principals and simulated cloud transports. A live contributor and independent reviewer, a corporate identity provider, and deliberate live Vertex cancellation or provider outage scenarios were not exercised. The optional emulator test was skipped because no emulator was configured. The installed dashboard never used SQLite for its operations.
- **Interpretation.** Dev includes earlier failures as well as verified runs. A first champion has no incumbent against which to claim an improvement. No study optimized its rule against final test data. These fixtures do not establish model suitability, anticipated workload in a real deployment, or accessibility of every upstream notebook chart.

## Managed verification log

All resources and records below are synthetic. The dashboard is a loopback client using Google sign-in. Application operations, real fits, object storage and catalog access are in Google Cloud.

1. Extended the provisioned test routes in `ml-lifecycle-dev` with six route-specific accounts, four private versioned buckets and scoped grants. Terraform added 58 resources, with zero updates or deletes to previous resources. A separate plan changed only the materialized registration outputs. The new QA and Production labels describe isolated test environments. No separate production project was accessed.
2. Cloud Run publisher jobs produced 3,613 QA and 3,634 Production rows in separate ID spaces. Dev retained 3,598 rows. The one-off jobs were removed. The three model definitions retain their tasks and targets.
3. Each Cloud Run identity passed 44 checks, including 12 cross-environment denials as evaluators. Three Vertex CustomJobs used the actual runners. Each runner had read access to its publication bucket and write access to its archive bucket. The runners were denied read/list/create permissions on all four foreign buckets and received HTTP 403 for all foreign versioned object metadata, including the existing Dev champion's estimator from both destinations. The checks do not read patient data or write to model storage.
4. Release build `783b2a98-b488-403c-a7a0-9035fb57b1e6` produced `sha256:79c76f4a461bee0819e92c931293773ff2f8fff7c6636fb93d9090e9ab6d9c3e`. The reviewed plan updated only the application image and the reference to a policy version containing the new resource scopes. The API and worker both reached ready revision 8. Reviewed 20 configuration changes, applied by preview hash, with no changed historical receipts, Dev dataset versions or pipeline pins.
5. All nine model/environment preflights selected the expected source commit and matching per-model template digests. Each model uses a different fingerprint, input, assignment, evaluation basis and runner in each environment. Preflight deliberately marks the training identity's runtime permissions unchecked. See the separate checks in step 3 and live Vertex jobs for actual execution evidence.
6. `npm run wb:environments -- history "$EVIDENCE"` checked all four existing successful Dev jobs and eight underlying custom jobs, downloaded the pinned model cards, and reconciled their metric reports in Chrome. Each binary job had 29 candidate, 29 internal and 29 dummy observations, multiclass had 21 each and regression had 12 each. All 41 reported confidence intervals across the four models reproduced with 100 patient resamples each. The original Dev handoff digest was unchanged.
7. The first isolated Cloud Build API qualification `5ecdabaa-ba92-4a04-add9-e22078021f95` passed the synthetic binary, multiclass, regression, temporal, legacy, recovery, promotion and approval cases. Its transport and transaction store were simulated inside a network-isolated build in Google Cloud. The subsequent combined qualification exposed a broad browser test selector. The test now waits for the training route and targets the named combobox.
8. `bash infra/workbench/check-central.sh` validated clean plans of 140 and 148 resources. `bash infra/workbench/check.sh` passed all nine tests, the zero-change attach check and the isolated provisioning plans. The example plans were never applied.
9. In Chrome, started from the frozen Dev champion, previewed 0.375 on 359 threshold rows from 120 patients and opened a new fixed-cutoff draft. Reviewed the effective settings and launched `run-6a08042a-c7a7-40df-8d3c-4da753ba7814`. The trainer, archive, receipt and independent checks all confirmed the exact setting. The candidate tied both previous and champion ROC AUC on the same 546 test rows. The required 0.005 gain was absent. Alerts fell from 474 to 261, false alerts from 269 to 101, and misses rose from 9 to 54. The candidate stayed ineligible and the incumbent stayed unchanged.
10. Retrained the original champion's recipe in QA. Vertex provisioned the underlying trainer for about 19 minutes. The 30-minute worker deadline was unchanged. The trainer and renderer executed and succeeded. QA chose 0.25718521094383334 for F2 on 366 development rows. ROC AUC was 0.7843480103852065 on 557 test rows. Verified the model card's exact bytes, independently checked all three score sets and all intervals, accepted revision 1 under the synthetic first-champion policy and verified the downloaded handoff. Changing its environment failed the issuance check.
11. A combined test run exposed a socket failure in the acceptance client during blocking fixture preparation. The harness now prepares follow-up publications asynchronously. The next run caught an advanced-preview request rejected by the Python worker. Restricted preview fields to the metric-check command, added a dispatch regression and repeated qualification. [Build c2b579cd-9b58-4b96-8a96-ea65f3d76ef7](evidence/ready-qualification.json) passed all eight arithmetic and dispatch tests, the 13-run API exercise and both browser tests, including restart, access checks, temporal training, gate approval, cancellation, supersession, legacy training and frozen incumbent rescoring. The earlier three clean-start passes are recorded in [the baseline evidence](acceptance.md).
12. Retrained the QA champion's recipe in Production (synthetic). Vertex ran the trainer and notebook renderer with caching disabled on both tasks. The trainer completed Optuna search, calibration and policy selection before test evaluation. It selected 0.2350590668696497 on 343 development rows. The resulting model scored 0.8170752124112336 ROC AUC on the 542 test rows. The comparison correctly had no Production incumbent. Accepted revision 1, issued a handoff with the Dev and QA run IDs, verified the download and rejected a changed copy. Neither destination runner could read the original Dev estimator.
13. Reconciled all seven verified fits against 13 bounded BigQuery views. The catalog contained 35 split-role records, 534 metric observations (including 13 nulls), 28 comparison rows, 626 artifact references, three champion records, two promotions and three handoffs for this scope. The comparison and issuance checks read operational revisions from the API. The separate [catalog query](../../workbench/check-managed-catalog.mjs) checked the projected values, including full precision and explicit missing results. No approval was expected for this single-operator installation.
14. Release `1d3d0eb5-6553-42a1-a8b8-b75f3c3c2834` produced `sha256:6cc1051c94e12074e0aec4d5ac1b77741d15a2df3b1e9d671291b192a7de4f71`. Terraform updated only the API and worker images. Both reached ready revision 9. Reopened and verified all three issued versions. The two repeat promotion reviews showed the existing destination result, preserved lineage, and selected the destination inputs, rule and template. Neither review submitted a command. [Clean pass 2](evidence/ready-qualification-2.json) completed with no pending events or quarantined conflicts.
15. Build `30d4412a-6402-4132-8cb4-3279a97d928c` produced `sha256:bd6ead6c33c87ac6c5abb2eef6b0c67a57e7a7b066ef4b45c20bfadbb7ac16b4`. Revision 10 of each service added explicit class order, positive class, operating rule parameters and a common cost series to the download. The image update changed no environment settings. A subsequent Terraform plan showed zero changes. The browser and the offline checker each matched all 15 displayed costs to the [real synthetic report](evidence/ready-metric-check.json) and [public contract](../../public/contracts/workbench/metric-check-v1.schema.json).
16. A simulated HTTP 503 during a custom 0.61 preview left the previous selection active and retry omitted the requested cutoff. The dashboard now hides outdated choices, success, export and draft actions. It preserves the exact request for retry. Repeated the interruption in Chrome and confirmed a real retry at 0.61. Checked [the separate return to the fitted rule](../../tests/workbench/evidence/ready-retry.png) for a requested cutoff of zero at 320, 390 and 1366 pixels. Verified recovery for custom error weights and multiclass confidence with identical request fields and values, and rechecked all six development previews and both review requests. These induced failures were client tests. Cloud Run handled the verification requests after recovery.
17. The [third clean qualification](evidence/ready-qualification-3.json) passed. The [first](evidence/ready-qualification.json), [second](evidence/ready-qualification-2.json) and third runs used fresh state and 57 distinct run IDs in all. Each recorded 13 API runs, five browser workflow runs and a separate cancellation. Each recovered a populated run after a worker and API restart, checked twelve downloaded JSON types, and finished with zero pending or quarantined events. Cloud Logging briefly lagged the final build. The reader now retries missing summaries with bounded delays. It never restarts a build.
18. The [Source Data check](evidence/ready-sources.json) navigated between Source Data and Pipeline connections with each model in each environment. All nine combinations matched the registered manifest and schema. Each included 14 columns and two ordered, generation-pinned input files. The three models share the synthetic source and split assignment within each environment. The source, ordered files and assignment fingerprints differ across environments. All nine deliberately mismatched environment requests returned 404. The single operator has access to all three environments. These requests test scope validation. The workload IAM denials in step 3 test independent bucket access.
19. A [second catalog read](evidence/ready-catalog-replay.json) used the retained IDs after the follow-up reviews. All 13 new BigQuery job IDs were distinct from the original reads. All projected run revisions, decision hashes, metric counts and artifact counts were unchanged. The largest query estimate was 4,709,032 bytes.
20. Browser build `55159957-340e-4643-82a8-1d811ce884ce` passed the interruption, draft, retraining and cancellation flows. The report collector correctly rejected its portfolio snapshot because six events were still awaiting projection after reevaluation. The following cancellation snapshot showed zero pending and zero quarantined. The test now waits up to 30 seconds for the worker and records the exact synchronized snapshot. This change affects the test only. The app continues to display real pending counts while the outbox drains.
21. The reviewed Cloud Build `dbc45cdf-3553-4f29-8ae6-8ff0131bb4ac` produced `sha256:3caf3598b7b20776ef147dcc5e8e6e81d4fc2460067d4e96318719e0182e0efb`. The saved Terraform plan modified only the two images. Cloud Run [reported](evidence/ready-release.json) 100% of traffic on `lifecycle-api-00011-bx7` and the single worker on `lifecycle-worker-00011-xs5`. Both used the reviewed version 5 policy and central store configuration. The follow-up Terraform plan had no changes. Chrome via `npm run wb:desktop` verified the authenticated dashboard, source and dataset selection and actual Dev preflight against revision 11. There were no unsynchronized events or conflicts at that checkpoint.
22. [Browser regression d6cbab06-ccc1-47c1-968a-a0c8d3f503d1](evidence/ready-browser-retry.json) passed both Chromium tests on a fresh installation. Retrying the interrupted 0.375 preview selected the requested value. The download and subsequent training draft matched it. The browser exercised a failed attempt, linked retry, approval gates, destination training, decision review, issuance, all twelve JSON downloads, cancellation and guided onboarding. Both retained snapshots recorded zero pending and zero quarantined events. The Cloud Build workspace was isolated from live model history.
23. `npm run wb:evidence` passed. It checked the original adapter and Dev ledgers, nine registered sources and preflights, the live workloads and catalog reads, the threshold export against the published schema, all three full Cloud Build passes and the browser regression. The new retained suites contain 63 distinct run IDs, including deliberate cancellations and failures. No additional Vertex training was used to repair the browser or test harness.

## Reproduce the checks

The following commands use the app root. The test suites operate on fixtures. The offline evidence check makes no cloud calls. The optional emulator test needs its own Firestore emulator. The [prior dedicated Firestore and BigQuery exercise](quality.md) used actual providers separately.

```sh
npm run build
npm run wb:schemas -- --check
npm test
npm run wb:test
npm run wb:evidence
../vertex-ai-pipelines/.venv/bin/python -m unittest discover -s workbench/runtime -p test_metrics.py
python3 infra/workbench/cloud-build.py --check
bash infra/workbench/check-central.sh
bash infra/workbench/check.sh
git diff --check
```

The [desktop installation](../../infra/workbench/CENTRAL.md#local-dashboard) needs its registered Google identity and Chrome. Use `npm start` to open the interactive dashboard. Each browser check uses a separate private loopback session. Keep the evidence folder private. Reads and exports can add audit records. These commands perform reviews and checks without submitting training, accepting models or issuing handoffs. The catalog comparison needs independent operator read access via ADC and caps billed bytes at 256 MiB per query. The fixed IDs assume the reviewed synthetic installation and the recorded revisions.

```sh
umask 077
EVIDENCE="$(mktemp -d)"
export WB_QUALITY_SCREENSHOTS="$EVIDENCE"
export WB_DATA_SCREENSHOTS="$EVIDENCE"
npm run wb:desktop
npm run wb:quality
npm run wb:interactions
npm run wb:monthly
npm run wb:bindings
npm run wb:timing
npm run wb:environments -- matrix "$EVIDENCE"
npm run wb:environments -- sources "$EVIDENCE"
npm run wb:environments -- history "$EVIDENCE"
npm run wb:environments -- rules "$EVIDENCE"
npm run wb:environments -- revisit "$EVIDENCE"
npm run wb:result -- inspect admission --recorded run-c8489845-5655-4e10-9964-0f439a56a70b
npm run wb:managed-catalog -- "$EVIDENCE" --recorded
```

To check the hosted services, run `python3 infra/workbench/check_release.py` from the [initialized installation](../../infra/workbench/CENTRAL.md#check-the-installed-api-and-coordinator). It checks observed API traffic and worker allocation against the installed image and configuration. The read-only inspector also has four offline cases for incomplete allocations, unexpected storage, the wrong IAM or policy settings, and lost worker capacity.

The following reconstructs only the reviewed synthetic configuration from the existing publications and Healthpipe image build. It needs the original initialized Terraform workspace, registry and permission to read the exact GCS generations. Review the file before any import. Reusing this test policy on real data would disable approval requirements.

```sh
python3 infra/workbench/prepare-dev.py 14bb9d14-ab85-4c60-9d41-faccf674e459 1797184529115741 \
  --qa-generation 1797226672425345 --prod-generation 1797226672719642 > "$EVIDENCE/registration.json"
```

### Commands that start billable jobs

Run only for an authorized test installation. The image variable is the immutable service image from the reviewed Terraform configuration. The API and worker permission probes use their workload identities. The runner probe starts one bounded Vertex CustomJob per route. The probe uses bucket IAM and object metadata only. To resume it, keep the original private directory and omit `--submit`.

```sh
IMAGE="$(jq -r '.application.image' infra/workbench/service.tfvars.json)"
python3 infra/workbench/cloud-check.py api --image "$IMAGE"
python3 infra/workbench/cloud-check.py worker --image "$IMAGE"
python3 infra/workbench/check-training-access.py "$EVIDENCE/runner" \
  'gs://ml-lifecycle-dev-wb-artifacts/archives/admission/dev/runs/run-9f8f66fb-1054-496f-9a74-ef0d0b44058d/bundle/estimator.joblib#1797195934244949' --submit
```

A clean qualification uses separate network-isolated containers in Cloud Build, fitted synthetic models, SQLite, and simulated Vertex and storage transports. It never starts a local trainer or touches registered model history. Use the returned build ID to collect a restricted summary after successful completion.

```sh
python3 infra/workbench/cloud-build.py --acceptance all
node --import tsx workbench/read-qualification.mjs "$BUILD_ID" > "$EVIDENCE/qualification.json"
```

For a change confined to the browser, run `python3 infra/workbench/cloud-build.py --acceptance browser` and collect that result with `node --import tsx workbench/read-qualification.mjs "$BUILD_ID" --browser`. The reader rejects a browser-only build as evidence of a full API pass.

The original managed sequence used `npm run wb:environments -- submit "$EVIDENCE" dev` for the fixed challenger. It used `submit` with `qa` and later `prod` for the two destination runs. Each submission persisted its ID before observation. Resume with `observe` and the same directory and environment. Use `inspect` to verify each completed job. For a first eligible destination with empty approval gates, `select` accepted the champion and issued a handoff. These actions change authoritative history. The harness refuses another submission into a populated exercise. Use the read-only checks above for the installed chain. The [two-principal procedure](operations.md#bounded-live-verification) covers a fresh installation that requires distinct live contributor and reviewer identities.
