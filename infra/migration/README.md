# Environment cutover and recovery

## Deployment record

Dev training now uses `ml-lifecycle-dev` and its dedicated pipeline-output bucket. QA handoffs target `ml-lifecycle-qa` and Prod handoffs target `ml-lifecycle-prod`. The table records the destinations at the December 6 rehearsal. [Dev training rollout](../../docs/training-pipelines.md) The provisioned standalone projects each own two versioned buckets, five BigQuery release tables, a pipeline template, a training runner and a separate evaluator account. Staging used additive writes. The live application still resolves the existing champions under their original model IDs.

| Environment | Verified staged catalog | Active write destination |
| --- | --- | --- |
| Dev | Three relocated snapshots, nine splits, and the three original measured model histories. In total six snapshots, 18 splits, three submissions and three evaluations. | `ml-lifecycle-shared.model_lifecycle_dev` |
| QA | Three relocated snapshots and nine splits | `ml-lifecycle-shared.model_lifecycle_qa` |
| Prod | Three relocated snapshots and nine splits | `ml-lifecycle-shared.model_lifecycle_prod` |

Null in the original inventory denotes an absent table. Zero is a counted empty table. Each of the three new datasets contained all five tables. The original scratch trial had one snapshot, three splits, one submission and one evaluation. The active Dev dataset gained the five tables when real scoring was registered. Historical replay checked 11 original trial pins and 20 additional Dev pins before applying the typed registration transaction.

[Initial inventory](before.json) · [Staged inventory](staged.json) · [Verified historical replay](historical-replay.json) · [Reconciled inventory](reconciled.json)

## Assignment of release responsibilities

| Responsibility | Current assignment | Needed for activation |
| --- | --- | --- |
| Platform operator | Open | Own one stage switch, historical read access, retention period and rollback contact |
| Data and model owners | Open | Approve the pinned equivalence record and scorer or issue a deliberate baseline decision |
| QA release owner | Open | Confirm the champion rule is the right bar in QA and Prod, and name who may impersonate each stage's evaluator |
| Prod release consumer | Open | Accept the versioned envelope and revalidate it before copying the bundle |
| Model reviewer and accessibility reviewer | Open | Perform the independent desktop walkthrough and assistive-technology review |

## Verification packet

The 60-day and 90-day Dev jobs were re-scored using their original immutable artifacts and registered holdouts. Their ROC AUCs were 0.8000 and 0.7844387755102041 across 81 patient-days for each horizon. The full receipts include the run resource, actual artifact object generations, evaluator report, scoring specification and population checksum. A separate shared workspace recorded the 60-day decision through the real desktop evaluator. A second browser profile opened its decision link. The original live workspace retained its two incumbent revisions.

[60-day measurement](measurement-60d.json) · [90-day measurement](measurement-90d.json) · [Real desktop rehearsal](desktop-rehearsal.json) · [Population comparisons](populations.json) · [Cold production request traces](desktop-trace.json)

In a second rehearsal, a browser opened a copy of the populated live workspace and remeasured its existing 60-day incumbent through the UI. The result was 0.8000. The original decision contents, champion ID and revision 1 survived the operation. A second browser reopened that historical decision. [Populated-workspace rehearsal](populated-rehearsal.json)

## Design acceptance

| Design items | Implemented and verified | Operational acceptance |
| --- | --- | --- |
| W01–02 · Evidence and shared history | The server checks both sides of a decision against immutable measurements. SQLite persists projects and decisions across browser profiles. The original browser data is backed up during migration. Imported handoffs keep only the environment runs, evaluations and releases this server recorded; the app names any handoff that lost results so it can be run again. | The 60-day and 90-day incumbent decisions are available in the shared workspace at revision 1. |
| W03–05 · Bindings, data and measurement | All nine stage-and-horizon publications have reconciled holdouts. Dev scoring records the immutable report in GCS and the measured result in BigQuery. A partial copy and lost submission response have regression tests. | The existing Dev route has a real measured rehearsal. The subsequent pipeline-selection pilot activated dedicated Dev training. Incumbent relocation requires its own approved comparison. |
| W06 · QA and Prod | QA and Prod each retrain the champion's recipe on their promoted data and score it on their own held-out patients. The project's champion rule judges each run against that environment's champion. The tests cover failed and superseded runs, the latest-QA rule for Prod and modified handoffs. | Live runs need the runner bucket grants and evaluator access below. Acceptance by a downstream release workflow awaits its owner. |
| W07–10 · Desktop | Each horizon has its own target and champion. The three browser journeys take five button activations from the selected horizon to starting evaluation. Unsupported scoring sends zero training requests. The register action fits at 1440 × 900. | An empty or one-point Overview fetches no chart chunk. Cold JavaScript falls from 1,016,278 bytes in the review to 620,541 bytes in the current trace. |
| W11–13 · Verification, cutover and handover | 46 TypeScript unit tests, 26 Chrome browser tests, 24 Python tests and eight live BigQuery checks passed. Each stage switch and rollback was exercised on an isolated copy of the registry. | Live per-stage activation, independent human accessibility review and recipient walkthroughs await assigned owners. |

The desktop integration tests substitute controlled Vertex responses for the paid training action. The real rehearsal reuses completed Dev training jobs and verifies their outputs with the live scorer. Each standalone Terraform workspace reports that its deployed resources match the plan.

## Stage activation and rollback

1. Read the active registry and compare its project ID and number, buckets, dataset, query-job project, region, runner and template digest against the relevant Terraform workspace. Preserve the current selection, pending training job resource and per-source delivery cursor.
2. Verify each new publication twice. `data/relocate.py` reads an exact source generation, uses create-only writes and verifies matching objects on retry. `data/check_relocation.py` checks original and destination membership, counts, feature contract and population checksum. `data/stage_inventory.py` registers the facts in the selected project using the five-table transaction. Keep the earlier pins available.
3. For a populated horizon, the data and model owners review the actual paired receipts and scorer. Approved records belong in `infra/approved-comparisons.json`. Each record names the project, target, horizon, approver, immutable approval evidence, original and destination dataset and split IDs, population digest, scoring specification digest and row count. The checked-in list is empty.
4. Once Dev is approved, record or drain pending runs and activate its standalone write binding. Use the desktop workflow to train, measure and reopen a new synthetic decision. Check a previously populated horizon separately. A change in the binding revision forces training preflight to run again.
5. Roll out QA after Dev verification. Each QA handoff repeats the Dev work in `ml-lifecycle-qa`. **Train in QA** submits the champion's recorded recipe on the QA pipeline template, as `ml-challenger-runner@ml-lifecycle-qa`. The run uses the snapshot, split and training inputs in `destination.input_data.promoted_data`. **Evaluate in QA** scores the result on QA's held-out patients as `ml-model-evaluator@ml-lifecycle-qa`. The app passes it when it is QA's first champion or beats QA's current champion by the project's threshold. Only the latest QA handoff can open Prod. Prod repeats both steps in `ml-lifecycle-prod`.

   Vertex checks that the runner can read and create objects anywhere in the artifact bucket before a run starts. [`resources.tf`](../platform/resources.tf) grants both in the QA and Prod workspaces. Operators need permission to impersonate each stage's evaluator; see `evaluator_users` below.

   ```sh
   cd infra/platform
   TF_WORKSPACE=qa terraform apply -var='evaluator_users=["user:you@example.com"]'
   TF_WORKSPACE=prod terraform apply -var='evaluator_users=["user:you@example.com"]'
   ```
6. The operator activates Prod after the receiving release workflow has accepted a test envelope. The consumer posts its exact envelope to the local `/api/release/verify` endpoint with `X-Model-Lifecycle: workspace`. The server accepts it only when QA and Prod both passed under evaluations it recorded itself. It also checks that the destination binding is unchanged and that the JSON matches the frozen handoff. The response names the Prod-trained model and its bundle. The receiving workflow verifies and copies the pinned files and records their resulting generations. After it deploys the model, the workflow reports the release to `/api/release/record` with the same header:

   ```sh
   jq -n --slurpfile handoff prod-handoff.json \
     '{handoff: $handoff[0], serving_ref: "projects/ml-lifecycle-prod/locations/us-central1/endpoints/ENDPOINT_ID", released_by: "release-workflow"}' |
   curl -sf -X POST http://127.0.0.1:5173/api/release/record \
     -H 'Content-Type: application/json' -H 'X-Model-Lifecycle: workspace' --data-binary @-
   ```

   The server verifies the handoff again and records the release once. A second report for the same handoff is refused. `released_at` is optional and defaults to the time of the request. It cannot be earlier than the handoff's Prod evaluation or the release now serving, and only the project's latest Prod handoff can be released, once it has passed. A newer Prod handoff, even a failed one, blocks an older one. The Prod stage then shows the serving endpoint and links the release it replaced. Recording a rollback to an earlier handoff is not supported yet: prepare and release a new Prod handoff instead.

Use the expected previous selection for a write switch. The production preview includes the registry in its browser assets and server configuration. Rebuild with `npm run build`, restart the preview, and reload the workspace after switching or rolling back. Confirm the project, input and binding revision in training preflight. Acknowledge or reconcile outstanding job IDs against their original parent before submitting new work. Keep evidence and historical read bindings in both locations.

```sh
python3 infra/platform/select_binding.py dev standalone --expected dev-shared
python3 infra/platform/select_binding.py dev shared --expected dev-standalone
```

The reversals were exercised on a separate copy of the registry. All three stages returned to the original configuration byte for byte. [Routing rehearsal](routing-rehearsal.json)

## Credentials and evidence contracts

The live server uses the local operator’s gcloud credentials to discover and submit bound Vertex runs. Dedicated stages use the digest-addressed registry template and a root below `gs://<project>-artifacts/pipelines/<model-project>/`. The scorer uses ADC on the historical Dev binding. Dedicated scoring impersonates `ml-model-evaluator@<project>.iam.gserviceaccount.com` for its GCS reads, immutable evaluation reports and BigQuery registration. Operators need permission to act as that evaluator. List them in the `evaluator_users` Terraform variable, for example `terraform apply -var='evaluator_users=["user:you@example.com"]'`. The list defaults to empty, so nobody can impersonate the evaluator until it is set.

The training runner can read manifests and training partitions. The evaluator can read the original data, membership and model bundle, create and inspect evidence under `evaluations/`, and register facts in the stage dataset. Custom measurement producers use an approved successful Dev Vertex job with a single digest-pinned `measurement` output. The ML owner configures `ML_MEASUREMENT_PRODUCERS` on the server as a JSON array of model project, service account, metric, scoring version and scoring specification SHA-256 using the field names in the verifier.

The example Prod handoff uses fixture artifacts. It shows the QA and Prod training runs and evaluations a release workflow receives. Demo exports use `demo://` destinations and simulated runs.

[Prod handoff contract](../../public/contracts/environment-handoff-v3.schema.json) · [Prod contract fixture](../../public/contracts/prod-handoff.example.json) · [External measurement verifier](../../server/externalMeasurement.ts) · [Release consumer verifier](../../server/releaseConsumer.ts)
