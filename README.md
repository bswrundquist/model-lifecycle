# Model Lifecycle

## Corporate workbench

One dashboard manages multiple logical models, approval policies and independently configured execution environments. A promotion runs the pinned pipeline again on the destination's approved publication. The destination selects a new fitted model. The workflow ends with a verifiable handoff.

**Using the desktop ZIP?** Follow the [first sign-in guide](docs/workbench/desktop.md). Each user needs their own Google account, assigned application role and desktop registration. The installed Dev, QA and Production routes all use synthetic data. The [administrator guide](infra/workbench/CENTRAL.md#register-another-operator) covers access and packaging.

From a source checkout, complete [desktop setup](infra/workbench/CENTRAL.md#local-dashboard), run `npm ci` once and run `npm start` on your Mac. It builds and opens the local dashboard at <http://127.0.0.1:4380/> with a private session for the central GCP installation. Your Google Cloud CLI account and a keyless desktop client authenticate to Cloud Run. The local process serves the UI and forwards authenticated requests. The `dev`, `preview`, `workbench` and `wb:local` aliases do the same. Use `npm run wb:cloud` for the separately hosted UI.

The API and worker run separately on Cloud Run. Vertex AI trains, Cloud Storage holds artifacts, Firestore coordinates operations and BigQuery records history. A development sandbox requires the [explicit local test command](docs/workbench/operations.md#optional-local-test-harness).

- [Use the dashboard and see screenshots](docs/screens.md)
- [Threshold choices, verified scores and managed Dev → QA → Production retraining](docs/workbench/readiness.md)
- [Earlier quality review with Vertex, Firestore, BigQuery and Chrome evidence](docs/workbench/quality.md)
- [Synthetic monthly encounters in GCP](infra/workbench/monthly/README.md)
- [Configure identities, start API and worker, import history and recover operations](docs/workbench/operations.md)
- [Resource resolution and architecture](docs/workbench/architecture.md) · [catalog and authority](docs/catalog.md)
- [External pipeline and split contracts](docs/runtime.md) · [published JSON schemas](public/contracts/workbench)
- [Connect existing resources or provision an isolated environment](infra/workbench/README.md)
- [Monitor worker health, catalog delays and Firestore errors](infra/workbench/MONITORING.md)
- [Implementation report, acceptance commands and evidence](docs/workbench/acceptance.md)

## Classic app and historical workflows

The following sections cover the earlier Vite application. Its browser demo, historical SQLite reader, fixed Dev/QA/Prod bindings, source-data catalog and release rehearsal remain available separately. The corporate process exposes only the workbench and its authenticated API. The [classic quick start](docs/quickstart.md) covers the earlier workspace.

### Classic demo

Install Node.js 22.13 or later with npm. From the app directory, install the locked dependencies and open the 30-day project in demo mode.

```sh
npm ci
npm run demo
```

### Rehearse your first promotion

1. On **Overview**, select **Submit Challenger** and then **Submit for evaluation**. The sample moves ROC AUC from 0.800 to 0.812, clearing the project's minimum improvement of 0.010. Close the decision to see the new champion.
2. Open **Promotion → Prepare QA handoff**. Leave **QA outcome** set to **Passes the champion rule** and select **Simulate QA run**.
3. Select **Prepare Prod handoff**, then **Simulate Prod run** and **Download handoff**. The JSON identifies the exact champion revision that passed QA and Prod. **Simulate release** records the deployment, and the handoff then shows what is serving. You can repeat the rehearsal with **Fails** to see where promotion stops.

Demo saves its simulated scores, decisions and handoffs in this browser. To open a live workspace, run `npm run classic:dev` and use the local URL printed in the terminal. Both commands serve the same app. To run the built app with its API, use `npm run build` followed by `npm run classic:preview`. The workspace mode in the top bar switches between demo and live. [Open the demo project](http://127.0.0.1:5173/?workspace=demo#/hospitalization-30d/overview) · [Open the live workspace](http://127.0.0.1:5173/)

## Train in Dev and promote a champion

Registering the bundled receipt and reviewing its split work locally. For a live fit, the server needs uv, authenticated Google Cloud CLI access and a provisioned Dev environment. Held-out scoring needs application-default credentials authorized to use the Dev evaluator. If **Check evaluator access** is refused, the app shows the `gcloud` grant to run, or set `evaluator_users` in `infra/platform`. Browsing the local Parquet catalog also uses uv. [Cloud setup and operator runbook](infra/migration/README.md)

1. In **Hospitalization Risk**, open the 30-day **All-cause admission** project. Each horizon has its own target, split, champion and selection policy. The **Model lifecycle** section links its data, training, evaluation and promotion records. [Open the 30-day project's data](http://127.0.0.1:5173/#/hospitalization-30d/data)
2. Under **Data → Register Dataset**, select **Use dataset and review holdout** for the bundled Dev receipt. Keep **Patient ID + time**. Check the three role counts and shared patients, then choose **Use this holdout**. If the split is already active, use **Review training**. The 30-day split contains 11,428 training rows, 1,222 validation rows and 1,340 held-out rows. Each patient stays in one group.
3. In **Training & runs**, choose the enabled pipeline and open **Training details → Check evaluator access**. **Train … challenger** submits one billable Vertex fit. To compare several recipes, **Review all Dev pipelines** shows the number of fits before submission. **Recover submission** reuses the original request and job ID.
4. Compare results on validation data. Open the candidate and select **Evaluate on held-out data**. For an incumbent comparison, measure both models on the approved basis. **Models → Decision history** shows the threshold and which model won. **Copy link** reopens that record for another browser connected to the same workspace.
5. In **Promotion**, select **Prepare QA handoff**. The reader looks up QA's own approved manifest and assignment, checks the destination pins and fails if the publication is missing. **Train in QA** submits the recorded recipe to QA's pipeline and runner. **Evaluate in QA** measures QA's own cohort.
6. After QA acceptance, repeat with **Prepare Prod handoff**, **Train in Prod** and **Evaluate in Prod** using Prod's own inputs. Evaluating in QA or Prod requires permission to impersonate that environment's evaluator. A historical candidate missing its original recipe needs a new qualified training run before promotion. For historical release records see the [classic operator notes](infra/migration/README.md).

On the family overview, select **Development**, **Quality assurance** or **Production** to inspect each horizon’s current champion or latest handoff. **Reference runs** opens a saved measurement and its replay controls. In **Models**, select a candidate to compare it with the champion, or select up to four models. The comparison shows the scoring basis and which training parameters differ.

For monthly retraining, keep the same project and register the new training snapshot. **Models** groups candidates by run month and shows each training window and decision. Open a candidate and expand **Verify this model** to inspect its replay.

The published Dev 30-day holdout has 1,340 patient-days, 80 patients and 186 positives from October 1–31, 2026. The 60-day and 90-day holdouts each have 81 patient-days and 62 patients from August 20–27, with 25 and 32 positives respectively.

## Add a family, model, split or pipeline

| To add | Where to start | What makes it usable |
| --- | --- | --- |
| A model family | **All Projects → Create Project** | Enter the new family name with its first outcome, horizon, project name and target column. Each project owns its own evaluation and champion. |
| An outcome or horizon | **Family overview → Add outcome or horizon** | Expand **Connect an existing dataset or pipeline** and choose **Start from a registration receipt**. The app fills the project ID, target and horizon, then opens the published splits for review. You can also enter a project ID and register data later. For managed training, an operator must also bind its inputs and scoring configuration. |
| A candidate for an existing project | **Train models**, or **Models → Import pipeline report** for a completed external fit | Preserve the fitted bundle and its training lineage. A manual nomination needs verified evaluation evidence before a live champion decision. |
| A dataset or patient split | In a bundled project, use **Data → Create GCS snapshot** for a new date range or **Review patient holdout → Define different patient percentages** for a new assignment. For a custom project, import its publisher's receipt. | Inspect the observed role counts and overlap, then choose the holdout for comparison. A managed fit uses the exact published input and assignment configured for its project. Custom splits can be used by an external pipeline. |
| A training pipeline | **Pipelines → Training pipelines → Register template** | Register the digest-qualified template for its supported projects, validate it and run the operator qualification for each intended project. Save an enabled version as the project default. |

The managed trainer supports binary patient-day outcomes with numeric features, patient-and-time membership, and ROC AUC. An operator adds a project with `python3 infra/platform/bindings.py --onboard ID --registration FILE --model-inputs FILE`, which copies, checks and applies the publication in one step. [Add a project to managed training](docs/training-pipelines.md#add-a-model-project-to-managed-training)

**Pipelines → Repository definitions** discovers each `pipelines/<name>/pipeline.py` or `pipelines/<name>/config.yaml` in the Vertex AI pipelines repository. The app server needs Git and repository read access for discovery. Source links point to the discovered revision. The template registration and qualification determine what a project can run. [Pipeline source repository](https://github.com/bswrundquist/vertex-ai-pipelines) · [Template authoring, project setup and recovery](docs/training-pipelines.md) · [Data contracts and patient partitioning](data/README.md)

## Evidence and recovery

New live selections export champion schema 3.0 with the evidence for each side. Live environment handoffs use schema 3.0. Stored historical handoffs retain their original payloads. A measured historical score without a pinned scorer receipt can be inspected and re-measured before a new comparison. Any relocated holdout requires the model and data owners’ approved comparison record.

The server uses `~/.model-lifecycle/workspace.sqlite` by default. `ML_WORKSPACE_DB` can select another database when starting the server. The service accepts same-origin loopback workspace commands. Every write checks the current revision. Browsers reload shared history on focus and during use. If a link identifies an unknown project or a record missing from that project, the app offers a link back to the workspace.

The first live visit preserves the original browser bytes and imports that history once. If two old profiles contain divergent champions for the same project, download both versions in recovery and reconcile them before importing. **Preserve browser copy and open shared history** retains the original and the newer browser copy. Reset in the demo workspace affects that browser’s rehearsal data. Back up the server with SQLite's online backup facility, which includes committed WAL transactions.

## Cloud routing and release

The example GCP project IDs in this repository are `ml-lifecycle-dev`, `ml-lifecycle-qa` and `ml-lifecycle-prod` in `us-central1` — replace them with your own custom GCP project IDs when provisioning Terraform (`infra/hierarchy`, `infra/platform`) or configuring **Project settings → Google Cloud projects**. Each stage owns a `model_lifecycle` BigQuery dataset, private versioned data and artifact buckets, a Vertex training runner, an evaluator identity, a metadata store and a versioned pipeline template. Each stage has its own write selection. Dev training runs in the configured Dev project and writes fitted bundles to `gs://<dev-project>-pipeline-runs/pipelines/`. QA handoffs target your QA project and Prod handoffs target your Prod project. Earlier measurements resolve through their recorded binding revision.

In **Project settings → Google Cloud projects**, select an environment and open **Cloud links and resource IDs** to inspect that stage. Training and scoring resolve the actual Dev binding on the server. A custom mapping needs a registered connector to launch live actions. Historical console and GCS links preserve their original owners and generations.

For platform provisioning, the controlled cutover, rollback, credential setup, QA and Prod reruns and release-consumer examples, see the [operator runbook and verification records](infra/migration/README.md). [Routing configuration](infra/stage-bindings.json) · [Prod handoff contract](public/contracts/environment-handoff-v3.schema.json) · [Prod handoff example](public/contracts/prod-handoff.example.json)

## Receive training results from Cloud Storage

Vertex pipelines write the fitted bundle and then a versioned `results.json`. Its Cloud Storage finalize notification starts a Cloud Run ingestion job through Pub/Sub. The job verifies the object generation, scores the pinned validation split and writes a receipt that **Training & runs** reads on refresh. [Result contract, deployment, and replay](docs/training-result-intake.md)

## Dev batch inference

The 60-day reference model has a pinned Cloud Run deployment. Under **Models → Inspect reference run → Batch inference**, inspect its model, snapshot, and BigQuery read-back receipt. The recorded deployment is in the earlier Dev project, `ml-lifecycle-shared`. Replaying a snapshot requires a deployment on the active Dev binding. [Open the app](http://127.0.0.1:5173/#/hospitalization-60d/verification/reference) · [Deployment and replay commands](inference/README.md)

## Verification

Run these local checks to exercise project state, data preparation, training, result intake, inference and browser workflows. The Python suite uses uv to resolve the trainer and evaluator dependencies. On macOS, XGBoost needs OpenMP. The browser command below uses an installed Google Chrome.

```sh
npm test
npm run test:python
npm run build
PLAYWRIGHT_CHANNEL=chrome npm run test:browser
```

The build includes the TypeScript check. The browser suite uses an isolated shared database and controlled cloud responses. The separate `npm run test:bigquery` command uses authenticated, bounded queries in temporary tables. The operator runbook links to a desktop rehearsal using a real Dev model.

## Manual BigQuery catalog

The Dev scratch trial contains one published snapshot, three saved splits, one model submission, and one measured ROC AUC. The lineage query returns the snapshot and membership manifest generations for the model. The score query groups measurements by metric, split, scoring specification, population digest, and row count. [Open the trial in BigQuery](https://console.cloud.google.com/bigquery?project=ml-lifecycle-shared&p=ml-lifecycle-shared&d=model_lifecycle_schema_trial_01&page=dataset) · [Review queries](bigquery/review.sql)

The downloadable worksheet runs the original receipt and training report in temporary tables. The score is `0.659035426100892641` across all 1,340 held-out synthetic patient-days. [Download the SQL worksheet](bigquery/worksheet.sql) · [Measured score and evidence pins](bigquery/measured_score.sql)

Run `npm run test:bigquery` with an authenticated `bq` CLI to exercise replay, rollback, lineage, and score comparisons in temporary tables in `ml-lifecycle-shared`, region `us-central1`. One check reads the named trial’s five table definitions. Each test query uses a 1 GiB billing cap.

## GCS patient data

Open **Hospitalization Risk → Data → Register Dataset** to review a published receipt and its assignments. After registration, **Open six-month GCS dataset** on the 30-day project opens the saved snapshot, its Cloud Storage location, and its three assignments. Use **Register Dataset → Published GCS manifest** to import a subsequent delivery's receipt.

The [data guide](data/README.md) covers the live GCS layout, the predictor and target contract, patient/time exclusions, generation-pinned training reads, incremental deliveries, and late labels.

Open **Source Data** from a model project's sidebar. It opens inside the project, so the sidebar stays on that model, as it does on **Family overview**. Select an environment and month to see row counts, distinct patients, encounter types, and downloads of the original Parquet files. **Feed monitoring** compares every month with a reference month: input drift as PSI, month-over-month row volume, and data-quality rule rates. The **Monitor** step in each project's lifecycle opens it for Prod. [Monitoring thresholds](data/README.md#feed-monitoring) Under **Published snapshots**, the **Active Dev training input** label identifies the exact receipt, dataset and patient-and-time split configured for each horizon. [Open Source Data](http://127.0.0.1:5173/source-data/) · [Table grains, quality checks, and how to append a month](data/README.md#local-monthly-encounter-data)

The dataset registry groups immutable snapshots under a logical dataset and a numbered definition. See [automatic delivery snapshots](data/README.md#automatic-delivery-snapshots) for the Dev delivery convention, automatic registration and correction workflow.
