# Workbench operator guide

Run commands from the application repository. [The walkthrough](../screens.md) covers the dashboard. [The acceptance ledger](acceptance.md) distinguishes local results from provider checks.

## Open the local dashboard with GCP execution

Run `npm start` after [desktop setup](../../infra/workbench/CENTRAL.md#local-dashboard). The browser uses a private loopback session. **Your permissions** shows the Google subject, Cloud Run API and worker, Vertex training, Firestore coordination and BigQuery catalog. Stop the dashboard with Ctrl+C. Cloud operations continue independently. If your browser session expires, restart the dashboard to issue a new one-time link. When your CLI account changes, use `gcloud auth login` for the registered user and restart.

Use `npm run wb:cloud` to open the hosted UI through IAP. Both clients use the same cloud API and model permissions. No launcher falls back to the sandbox on authentication or network failure.

For the installed GCP dashboard run `npm run build` once, then `npm run wb:desktop` for the source catalog, verified manifest download and training review. The review checks the submitter, storage project numbers, regional constraints and default Vertex metadata store. A separate image grant check and an actual Vertex execution are needed to establish that all runtime identities can pull the images. Review alone starts no job.

Run `npm run wb:quality`, `npm run wb:interactions`, `npm run wb:bindings`, `npm run wb:monthly` and `npm run wb:timing` for browser checks with the installed Dev examples. The checks use separate loopback listeners and Chrome profiles. Set `WB_QUALITY_SCREENSHOTS` to a private directory for screenshots and results. Review these before sharing. These commands make reads, validate proposals and log authorized inspections and exports. They cannot submit a training command or apply configuration. The timing check requires a matching verified fit and a suggested deadline above the 350-second test setting.

Use `npm run wb:result -- inspect admission --recorded run-9f8f66fb-1054-496f-9a74-ef0d0b44058d` to reopen the Dev champion, check the model card and downloads, and verify the issued handoff and a tampered copy through the API. The `--recorded` form only permits inspection of a run in [the original Dev ledger](evidence/quality-gcp.json) or [the managed verification record](evidence/ready-managed.json). It requires the original installation and an authorized session. Keep the original HTML in its protected viewer.

An operator with existing BigQuery access and Application Default Credentials can run `npm run wb:projection` to compare those Dev records with eleven catalog views. It dry-runs each parameterized query, permits at most 256 MiB billed per query, disables caching and reads up to 256 rows. It expects the recorded current champion and run revisions. A legitimate later decision may change them. Check the issuance record and current decision separately before investigating projection lag. No dashboard user needs direct dataset access. Use `npm run wb:evidence` for offline checks that do not query providers.

For full synthetic training without running a local worker, use `python3 infra/workbench/cloud-build.py --acceptance all` with the configured builder. [The quality review](quality.md) records coverage, partial runs and the distinction between isolated and live tests.

## Review a classifier

1. Pick the model and environment. **Data** shows the approved training publication. **Configuration → Source Data** opens the upstream catalog. The synthetic monthly feed is a separate report. A new month never replaces a training publication automatically.
2. Open a completed Healthpipe run and choose **Thresholds**. The fitted model used the displayed rule on the final test split. If a recorded champion or previous run used the identical basis, expand **Compare frozen cutoffs on the same test rows**. This shows what actually happened at each model’s own cutoff. Historical scores from a different cohort cannot fill this table.
3. Choose **Compare thresholds**. The worker checks the pinned archive and shows alternatives on the independent threshold split. Look at the patient and row counts. Compare missed positives, false alerts, recall, precision, workload and cost per row. An alert means the positive probability met or exceeded the shown value. A rule that makes no alerts has undefined precision.
4. Try a fixed cutoff or expand **Try an alert limit, error costs or a performance constraint**. Use a fraction such as `0.18` for an 18% alert capacity. Error costs are nonnegative weights per false positive and false negative. At least one must be positive. Adjusting those costs reprices the comparison table. The original policy and the final metrics remain frozen. The exported report contains the recorded values and the requested preview, each with its own rule.
5. **Use rule in new run** opens a draft. A fixed value is carried exactly. An automatic rule carries the objective and its constraint. Each subsequent fit selects its own cutoff on development data. Review the selected pipeline, publication, split, budget and limits. **Review training** runs preflight. Only the separate confirmation submits the job. Start an ordinary new run to change the source rule. Retraining from an accepted recipe pins that rule. If verification fails, **Retry verification** repeats the exact request. **Return to fitted rule** discards the requested preview and rechecks the archived policy.
6. For multiclass models, use **Compare confidence cutoffs**. The most probable class wins, and predictions below minimum confidence go to review. Compare coverage with accuracy among accepted predictions. Regression has **Metric verification** without a classification cutoff.

If metric verification fails, use the status and correlation ID to check access to the registered generations, the archive hashes and the pinned worker version. **Retry verification** reads the same historical evidence. It never launches training. A missing or changed object needs its original version restored. Never point the recorded run at a replacement.

## Retrain an accepted model

Open **Promotions & approvals → Compare environments**. The frozen source row and current destination rows show compiled CPU and memory, trials, worker deadline, shared jobs and retries. **Matching limits** compares these settings. Check the project, region, identity, input and output roots too. The same project and region share capacity across models. Each destination uses its own approved population, split, service accounts and archive.

Use **Retrain in …** on the permitted path. Review the source lineage, effective configuration, input and approval gates. After submission, **Waiting for compute** means the Vertex task exists and the underlying CustomJob is still waiting. The orchestration deadline includes provisioning. If the browser closes, reopen the same run ID. Use **Refresh job** to observe the existing job. A terminal failure or confirmed cancellation can lead to **Retry training**, which reviews a new linked attempt. A delayed archive needs **Check archive** or **Retry ingestion**. A failed renderer can use its verified canonical card or a renderer-only repair. Preserve the original training ID.

Review the destination comparison. The first champion must pass absolute quality, data and card gates. Subsequent candidates must also beat the target incumbent under the configured rule. A tie on ROC AUC can coexist with large changes in misses and false alerts. Set appropriate guardrails for the intended use. Complete the configured approvals and **Accept champion**. **Create handoff** issues immutable evidence. Download the JSON and use **Verify handoff** to check it against the issuance record. Issuance is historical and does not imply continued eligibility.

For commands and the exact synthetic scope, see the [managed acceptance procedure](readiness.md#reproduce-the-checks).

## Optional local test harness

Install Git, Node.js 22.13 or newer with npm and uv. A Chromium browser is needed only for UI tests. The test setup installs Python 3.12 in the pipeline environment, synchronizes the locked study dependencies and installs the legacy adapter in a separate environment.

```sh
npm ci
npm run wb:setup
npm run wb:sandbox
```

Only use this separate sandbox on a development machine where local training is intended. It defaults to the same loopback port as the Mac client. The sandbox accepts a development administrator called `local`. The first start prepares four logical models with synthetic publications, two shared and dedicated routing examples and seven source integrations. Training is real and begins on request. Local project names represent configuration only. There is no managed billing or cloud permission check. SQLite, approved inputs, managed job substitutes, reports and fitted models all remain inside `WB_ROOT`, which defaults to `~/.model-lifecycle/workbench`. Keep this directory private. A local GCS generation substitute for an archive object is the SHA-256 of its exact bytes.

For empty onboarding, start with `WB_ROOT="$(mktemp -d)" WB_EMPTY=1 npm run wb:sandbox`. **Load synthetic workspace** registers the example profiles and feeds. **Register model** and **Connect pipeline** create independent logical records. The same data publication can only be reused where it is approved for that model and environment. An administrator can also import a [configuration](../../public/contracts/workbench/configuration-v1.schema.json) after reviewing the impact preview. To preserve an existing upstream checkout, set `HEALTHPIPE_ROOT` to a new path before setup and keep it set for both processes. Do not run two setup jobs against one virtual environment.

For separate processes use two terminals with the same explicit root. In this mode, use the bootstrap button for a first-time local workspace. Each process serves `/healthz` and `/readyz`. The worker accepts health requests only. The older `npm run classic:dev` server has a hot-reloaded client at `/workbench/` and a loopback proxy to port 4380 during development.

```sh
WB_MODE=local WB_ROOT="$HOME/.model-lifecycle/workbench" PORT=4380 npm run wb:api
WB_MODE=local WB_ROOT="$HOME/.model-lifecycle/workbench" PORT=4381 npm run wb:worker
```

The API can exit while a worker runs. The local trainer runs under a separate supervisor with an exclusive claim, digest, heartbeat and terminal receipt. An expired lease lets another coordinator observe the same job. Shutdown prevents new claims. A sudden worker loss leaves the existing supervisor or Vertex job responsible for the fit.

## Install the corporate service

Follow the [infrastructure guide](../../infra/workbench/README.md) to attach or provision. Keep the Terraform state for a managed installation separate from a validation-only attach state. The [example registration](../../infra/workbench/examples/registration.json) uses placeholder pins. Replace them using the actual approved publications, source revisions and immutable images. There is no automatic sample or destination fallback.

Build and check the image locally with Docker BuildKit. The build bundles the selected upstream Git commit and ignores the sibling working tree and credential configuration. Keep `HEALTHPIPE_COMMIT` and `HEALTHPIPE_ROOT` consistent. The container runs as the unprivileged Node account under tini. Its default role is API on port 8080. Give the independent coordinator CPU outside request processing and a minimum of one running instance. Use the same image and `npm run wb:worker` for that role.

```sh
bash workbench/container.sh
bash workbench/check-container.sh
```

| Setting | Meaning |
| --- | --- |
| `WB_MODE=cloud` | Required for a shared deployment. Never expose the loopback identity on a corporate ingress. |
| `WB_STORE` | Terraform output `store` as JSON. Fields are `kind=cloud`, Firestore `project` and `database`, BigQuery `catalogProject`, `dataset`, `location`, `queryProject`, optional `maximumBytesBilled` and `metadata`. |
| `WB_AUTH_FILE` | Read-only mounted JSON policy on both roles. Start from [gateway.json](../../infra/workbench/examples/gateway.json) merged with the reviewed Terraform `deployment_policy`. |
| `WB_ROOT` | Private temporary workspace for cloud workers. Use a protected persistent location for operator backups. Cloud authority, reports and fitted archives reside in their configured services. |
| `HEALTHPIPE_ROOT`, `WB_RUNTIMES` | Locked compiler and scoring checkout, and optional map of exact `https://host/team/repo@commit` to approved checkout paths. |
| `PORT` | Role's listener port. Production defaults to 8080 in the image. |
| `WB_PAUSE_WORKER` | If set, disable coordination for maintenance while leaving projection active. Unset it for normal operations. |
| `WB_BACKLOG_SECONDS` | Worker threshold for the oldest pending catalog event. Defaults to 300 seconds. Accepts whole seconds from 30 through 86400. |

The gateway terminates HTTPS, strips incoming assertion headers, authenticates the user, and injects a short-lived signed `X-Workbench-Assertion` for **all** requests, including assets and artifact downloads. Keep service ingress private and restrict invocation to that gateway. Keep provider credentials, private keys and bearer tokens out of the web client. Configure the exact browser origin, issuer, audience, public JWKS endpoint or pinned public key set, and the active subject directory. RS256 and ES256 assertions require `sub`, `iat`, `exp` and an age of at most ten minutes. Group-based grants require an intersection between verified group claims and the subject directory. The worker consults the directory again on deferred work and approval consumption. Revoke or change grants in the directory and roll out the revised file to both services. Historical decisions retain the original reviewer and role.

The gateway owns browser sessions. Use Secure, HttpOnly, SameSite cookies and short session lifetimes with the organization's revocation policy. The API rejects mismatched origins, cross-site requests and non-JSON command bodies. It exposes no cross-origin credential grant. Health endpoints return only status. A missing cloud store, auth policy or key source stops startup. Inspect structured logs by the response's `X-Request-Id`. The client never supplies authoritative account names or a project override on a launch.

| Capability | Access |
| --- | --- |
| Viewer | Read scoped models, evidence, history, verified card and ordinary exports. |
| Contributor | Request and observe training, cancel, repair, reconcile, accept after gates and issue handoffs. |
| Approver | Record a configured review with reason. A policy can designate a contributor or administrator instead and require separate people. |
| Administrator | All capabilities in the grant's scope, configuration changes and restricted registered-object downloads. Pipeline registration and platform-wide operations require a global grant. |

Use distinct IAM boundaries and service accounts for different environments. The allowlisted resource tuples bind project, region, independent bucket owners, approved input root, runner, evaluator, submitter, metadata store and optional encryption and networking. Storage prefixes alone do not confer isolation. The API needs only the scoped authorities in the [IAM matrix](../../infra/workbench/README.md). The worker impersonates the destination evaluator and submitter using ADC. Keep all raw catalog and Firestore access with application identities. Set `WB_STORE.metadata.minGroupSize` and `allowFreeText` under your metadata policy. By default cloud projection suppresses small measurements and free text. Set gateway `allowComments` only if unstructured review reasons may enter operational history. Otherwise the actor, time, scope, outcome and a standardized reason are retained.

## Monitor coordination and catalog delivery

Worker logs report coordination failures, projection failures, delayed delivery and quarantined events. Inspect `operation`, `source`, `status` and `correlation` together. A worker samples global pending and quarantine counts and the oldest pending age roughly once per minute. Persistent errors are throttled for five minutes per source or task. Recovery emits an INFO record with the same correlation when available. Quarantines signal on a count increase or a nonzero count at startup. Retain the conflicting evidence for investigation.

The [optional Monitoring policies](../../infra/workbench/MONITORING.md) use existing channels. They cover those four log events, missing healthy worker probes and Firestore request failures. The base installation sends no notifications. Attach mode only describes and verifies the expected policies. A healthy process alone cannot confirm that the central catalog is current. Use [catalog recovery](../catalog.md#recovery) when a delay persists.

## Register a pipeline

1. Add the HTTPS Git host to `gitHosts`. An authenticated connection names an alias in `secrets`. Its value is an absolute read-only mounted path. The secret JSON contains exactly `repository`, `username` and `password`. Bind it to the same repository URL. Keep the actual credential out of registration JSON. Discovery disables terminal prompts and redirects, fetches a bare tree, resolves the commit and lists entries under `pipelines/`. It executes no repository Python.
2. Review the resolved revision in a separate build environment with no patient-data access. Install its own locked environment, run the [compiler and parity checks](../runtime.md), and deploy the reviewed checkout read-only. Add a `WB_RUNTIMES` mapping to both roles for an additional compatible repository. The mapping is deployment configuration. It never comes from a browser. Never execute unreviewed code in an application account.
3. Qualify the approved images and list their full digests in `allowedImages`. A precompiled graph requires an exact generation-qualified GCS URI and its digest in `allowedTemplates`. Healthpipe also matches the graph to the trusted compiler, verifies actual CPU and GiB limits, disables caching, and checks its native schema and output routing. The [adapter protocol](../../workbench/runtime/contract.md) describes five roles and the optional publisher-side three-role bridge.
4. Select the connection, publication and environment on **New run**. A successful discovery is insufficient for submission. Review lists verified, failed and untested checks. Runtime estimates use observed studies. A setting change requires another review. Multiple models in one project and region use the same quota pool.

The legacy adapter supports a flat KFP graph with a binary numeric `patient_time` publication, exact three roles, `inputs_manifest`, optional declared `training_parameters` defaults, one identifiable model producer and a root `challenger` publisher. It checks template and bundle pins and measures ROC AUC on the final holdout. The bundled local graph uses one fit, 1 CPU and 1 GiB. This adapter has no notebook card. Use a policy allowing historical card absence only for this explicit contract. Managed legacy templates require digest-qualified executor images and matching compiled resources. Unsupported task or graph shapes fail before submission. Use Healthpipe for the three native task families.

## Commands, evidence and recovery

The same-origin JSON API lives at `/api/wb/`. An authorized client can call `GET state`, `GET history` with scope and cursor, and `GET exports/{runId}/{type}`. Supported export types are `run`, `requested`, `resolved`, `execution`, `receipt`, `comparison`, `metrics`, `runtime`, `evaluation`, `lineage`, `approvals`, `artifacts` and `handoff`. [Published JSON Schemas](../../public/contracts/workbench) are also available at `/contracts/workbench/` by filename. Dashboard JSON actions recheck authorization at `POST export` and log the record, actor and action without accepting an arbitrary payload as evidence.

Use the [refresh cursor](../catalog.md#dashboard-refreshes-across-containers) for polling. Send `GET state?since=CURSOR` only while retaining the corresponding snapshot. Clear it on sign-out or denied access. Configuration clients can request `POST import?ack=1` or local `POST bootstrap?ack=1` to skip returning a redundant snapshot.

- Send editable registrations to `POST preview` inside `config`. Apply `POST import` with the same config and returned hash. Resolve unknown secrets, pins and shared profile impacts first. Use revision 0 for new records. The preview checks the current configuration version again on commit.
- `POST preflight` takes `model`, `environment` and optional `dataset`, `pipeline`, `overrides`, `sourceRunId` or `retryOf`. Only approved fields are accepted. Keep the returned request, run ID and configuration digest.
- `POST command` takes a caller-generated key, action and run ID. Launch also requires the exact reviewed `request` and `hash`. Repeat the identical key and body on an ambiguous response. A different body returns conflict. Use **Recover submission** for a paused job and **Refresh job** for a new observation. Never create another fit for an unconfirmed submission. A retry of a terminally failed job references the original ID and receives a fresh operation, attempt and run. **Cancel run** wakes a paused observer. Wait for the recorded terminal state before retrying. If the job completed during cancellation, its actual result takes precedence. A changed study needs a fresh review.
- Approval binds to the requested configuration for training and the measured decision for later gates. Changes to the incumbent or governing rule require reevaluation. Superseding a source champion leaves an earlier pinned destination request intact. A failed later promotion has no authority over another candidate. Only the current champion can receive a new issuance. A changed rule after acceptance triggers review against the original comparator. Issued history stays immutable.
- The worker polls independently. A registered subject in `eventProducers` with a scoped contributor grant may send `POST observations` to request an earlier observation. The [typed message](../../server/workbench/events.ts) binds producer, event ID, run, scope, job, configuration hash and time. Storage notices must also identify a registered URI, generation and digest. The event cannot mark a fit successful. Replays are harmless, conflicting payloads go to quarantine, and delayed running events cannot replace terminal observations.
- For a failed independent renderer, inspect the training task and canonical card first. **Retry ingestion** rechecks the original archive. **Render card again** reads the exact executed notebook and adds a new card pin. Restore missing IAM access or protected generations before retry. A render failure preserves the model and comparison. The card viewer serves only registered pins with a 25 MiB limit and an isolated static preview. Original downloads may contain active notebook HTML. Open them only in an appropriate isolated viewer.
- **Verify handoff** or `POST verify` compares parsed JSON, its canonical SHA-256 and the authority's immutable issuance record. An issued handoff can remain valid historical evidence after losing current eligibility. This service offers online verification only. The handoff contains references and runtime evidence. Obtain artifacts with destination IAM or the scoped registered-object route. Transient signed URLs are never included.

For example, run these commands against the same local issuer that created the handoff.

```sh
base=http://127.0.0.1:4380/api/wb
curl --fail "$base/exports/$RUN_ID/handoff" -o approved.json
curl --fail -H 'Content-Type: application/json' --data-binary @approved.json "$base/verify"
```

For delayed projections inspect the pending and quarantine counts, then use [bounded reconciliation](../catalog.md#recovery). On a job fingerprint mismatch, preserve the conflicting job, inspect the authoritative request and quarantine with the platform owner. Never edit a frozen receipt to force a match.

## Migrate legacy history

Run the import in a controlled environment with a persistent, private backup volume. For cloud migration set `WB_MODE=cloud`, the same store and auth file as the API, and a short-lived global administrator assertion at `WB_MIGRATION_ASSERTION_FILE`. The CLI prints each backup digest, imported records and conflict IDs. A conflict exits 2. Keep the source immutable until independently verified.

```sh
WB_MODE=local WB_OPERATOR=history-import npm run wb:migrate -- \
  /path/to/original.sqlite /path/to/browser-workspace.json infra/stage-bindings.json \
  public/datasets/dev/patient-observations.json /path/to/legacy-handoff.json
```

The importer opens SQLite read-only and uses an online backup including committed WAL changes. JSON inputs retain exact bytes. Files are content-addressed under `WB_ROOT/backups` with user-only permissions. The catalog records historical identifiers, versions, timestamps, resource pins, evaluation evidence and launch receipts with provenance. Original membership, arbitrary historical input lists, and raw operator data remain in restricted backups. **Resources & settings → Catalog history → migration** reads that evidence after projection. Duplicate imports are safe. Conflicting champions at the same revision are flagged for review and never promoted by the importer. Missing recipe, scoring or card evidence requires a new qualified run. Preserve the classic workspace for original readers.

## Bounded live verification

Start with the [live example](../../infra/workbench/examples/live.json) and replace every placeholder. Choose a dedicated synthetic model with no existing champions. A local administrator's browser credential cannot substitute for these two principals. The controlled gateway must accept the contributor and reviewer credentials as bearer tokens on its private API and forward the verified signed assertions to the workbench. Keep both files outside the repository. The verifier reads them again on each request to allow short-lived rotation.

1. Run the [attach verifier](../../infra/workbench/README.md) for the isolated target and the [live catalog harness](../catalog.md#verification) against an explicitly named disposable central dataset and Firestore database. Confirm regional storage, registry image pulls, cross-project impersonation and denied reads across environments. Use separate service accounts and bucket IAM.
2. Register the signed-off destinations, source pin, image digests and exact publications. Check the model and reviewer grants. Permit only bounded synthetic jobs. The verifier caps rows at 25,000, budget at 6, concurrency at 2, CPU at 4, memory at 16 GiB and the deadline at 3,600 seconds. It refuses execution or storage outside the supplied lists.
3. Run the command below with the deployment's actual project and bucket names. Keep the checkpoint directory private. The tool can incur Vertex, object and query charges. It resubmits the same command key to test idempotency, follows each fresh destination job, requires the verified report, consumes the configured gates with the separate principal, verifies issuance and waits for the same digest through the projected BigQuery history.
4. On an ambiguous connection failure, resume with the same directory. If a request failed its policy, preserve that result and investigate the pipeline or route. Never loosen a rule or change observations to pass a smoke test. Repeat with the intended synthetic multiclass and regression registrations and the dedicated project. Include the temporal registration where deployed.

```sh
npm run wb:live -- /secure/path/live.json
```
