# Model Lifecycle

Model Lifecycle helps data scientists and reviewers train, compare and approve models across environments. One dashboard tracks binary classification, multiclass classification and regression from the first run to a verified handoff.

**Promotion means retraining.** When you choose **Retrain in QA**, Vertex AI runs the approved recipe on QA’s own data and split assignments. The pipeline selects a new fitted model. Reviewers compare it with the QA champion under QA’s policy. The handoff records the decision and links to the exact artifacts. Serving and traffic management belong to the receiving system.

## Start here

| Your goal | First step |
| --- | --- |
| Use your organization’s workbench | Open the HTTPS address from your administrator, sign in and [review your first run](#review-your-first-run). You can use the hosted dashboard without cloning this repository. |
| Set up your own GCP installation | [Map your resources](#map-your-resources), then [connect or provision them](#set-up-your-own-gcp-installation). |
| Try the workflow with synthetic data | [Start an isolated sandbox](#try-the-synthetic-sandbox). This option runs training locally. |
| Use the original pilot on a Mac | Follow the [desktop sign-in guide](docs/workbench/desktop.md) or [start the pilot from source](#use-the-original-pilot-on-a-mac). Only the dashboard and its authenticated proxy run on the Mac. |
| Maintain the earlier Vite and SQLite application | See the [classic guide](docs/classic.md) or [migrate historical records](docs/workbench/operations.md#migrate-legacy-history). |

**`npm start` targets the original pilot.** For a different hosted installation, open its address directly. From a source checkout you can also run `WB_URL=https://workbench.example.org npm run wb:cloud` with your own HTTPS origin. The launcher prints the URL and opens it on macOS.

## Map your resources

Start with one model, one environment and one approved dataset. Add a second environment once you can verify the first run. You can reuse a GCP project across models.

| Concept | What to decide | Example |
| --- | --- | --- |
| Model | Stable ID, owner, task and target. Family and prediction horizon are optional. | `admission` predicts `admission_30d` |
| Environment | Display name, default execution route, trial budget and allowed destinations | Dev allows retraining in QA |
| Route | Vertex project and region, service accounts, input and artifact buckets and each bucket’s owning project | `shared-dev` runs in `example-wb-dev` |
| Binding | Which route, dataset, pipeline, decision policy and permitted overrides a model uses in that environment | `admission` in Dev uses `admission--dev` and `simple-classification` |
| Shared services | API and worker location, Firestore database, BigQuery dataset and query billing project | All models share the catalog in `example-wb-central` |

Read the [resource example](infra/workbench/examples/common.tfvars.example) alongside its [model registrations](infra/workbench/examples/registration.json). Both `admission` and `state` use `shared-dev`. The regression model `utilization` uses `dedicated-dev`, trains in `example-wb-dedicated` and writes artifacts to a bucket owned by `example-wb-archive`. The central catalog stays the same.

- **Configuration** resolves in order from platform defaults through environment profile, model/environment overrides and permitted run overrides. Each run freezes the effective settings. Updating a profile affects future requests.
- **Compute** shares a concurrency limit across models in the same execution project and region. The Vertex project determines billing and quota. Labels help allocate costs in reports.
- **Access** follows the route’s service accounts and bucket IAM. Share a route only where its models may share that access. Use separate identities and buckets for isolated environments. Object prefixes organize files.
- **History** lives in BigQuery. One Firestore database coordinates accepted commands, approvals and champion revisions. A Cloud Run worker continues after the browser closes and delivers committed events to BigQuery. A pending catalog update can appear after a decision. Fitted models, predictions and reports stay in the authorized environment’s Cloud Storage.

See the [architecture](docs/workbench/architecture.md) and [catalog guide](docs/catalog.md) for the authority and recovery rules.

## Set up your own GCP installation

### 1. Check the source and examples

Use Git, Node.js 22.13 or newer and npm. The infrastructure check also needs Bash, Python 3 and Terraform 1.9 or newer within the 1.x series. Run commands from the repository root after cloning.

```sh
git clone https://github.com/bswrundquist/model-lifecycle.git
cd model-lifecycle
npm ci
npm run build
npm test
npm run wb:test
npm run wb:schemas -- --check
npm run wb:evidence
bash infra/workbench/check.sh
```

These checks build the app, test the workbench, validate schemas, check recorded evidence and plan both Terraform examples in temporary directories. They make no changes to your GCP resources. Live IAM and Vertex execution need a separate check.

### 2. Choose who owns the infrastructure

Use [a private state location and authorized deployment identity](infra/workbench/README.md#state-and-authorization). Give each installation and ownership mode its own state. In a fresh checkout, copy [common.tfvars.example](infra/workbench/examples/common.tfvars.example) to `infra/workbench/resources.tfvars` and **one** mode example to `infra/workbench/mode.tfvars`.

| Mode | Use it when | What to check |
| --- | --- | --- |
| [Attach](infra/workbench/examples/attach.tfvars.example) | Your team already owns the resources and hosting. | Keep `verify_existing` enabled. The [attach plan](infra/workbench/README.md#connect-existing-resources) must show zero resource changes. Owners supply the catalog schema, IAM and hosting. |
| [Provision](infra/workbench/examples/provision.tfvars.example) | Terraform should create and manage an isolated installation. | Follow the [two-stage setup](infra/workbench/README.md#provision-an-isolated-installation). Create the base resources first, then publish the image and policy before enabling the private API and worker. |

Replace project IDs, locations, identities, registry, bucket names, network and encryption references with your own. Set `registration_file = null` until you have approved publications and images. **The sample generations, hashes, quality thresholds and approval settings are synthetic fixtures.** Keep real credentials, policy files, plans and state out of Git. Review each plan before applying it. Provisioned resources and running workers can incur charges.

### 3. Register your data, pipeline and policy

Set `registration_file` to the path of your private copy of [registration.json](infra/workbench/examples/registration.json), relative to `infra/workbench`. Keep IDs consistent across its four sections.

1. **Models** define the prediction task. Pick the target and owner before choosing compute.
2. **Datasets** reference an [approved publication](workbench/runtime/evidence/publication-example.json) for each destination. Ask the publisher for the target definition, permitted features, ordered shards, split assignments, object generations and SHA-256 hashes. The publisher owns data preparation and scrubbing. [Publication contract](docs/runtime.md#publish-an-approved-destination-contract)
3. **Pipelines** identify the reviewed repository, commit, entry point and immutable images. For another compatible repository, allow its Git host, mount any required secret by reference and map `https://host/team/repo@COMMIT` to the reviewed checkout in `application.runtimes` on both services. Use the full commit and locked Python environment. Even a precompiled template needs a matching runtime for validation and scoring. [Qualify a pipeline](docs/workbench/operations.md#register-a-pipeline)
4. **Bindings** connect the three records to a route. Set the primary metric, direction, minimum quality, improvement margin, guardrails, card requirement and approval gates. Decide who may approve and whether the requester may also approve. The first champion must pass the applicable absolute gates.

The reference [Healthpipe adapter](docs/runtime.md#register-and-qualify-an-executable) passes `config_uri` and `run_id`. Trial budget maps to `search.budget`. CPU and memory come from the compiled tasks. Preserve the five roles `train`, `tune`, `calibration`, `threshold` and `test`. The [legacy adapter](docs/workbench/operations.md#register-a-pipeline) supports the narrower three-role binary workflow with `inputs_manifest` and a `challenger` output.

### 4. Connect sign-in and import the configuration

Adapt the [gateway example](infra/workbench/examples/gateway.json) to your issuer, audience, signing keys, browser origin and directory. Assign viewer, contributor, approver or administrator rights by model and environment. The trusted gateway strips incoming assertion headers and supplies its own signed assertion. Follow [gateway and import](infra/workbench/README.md#gateway-and-import) to combine that policy with Terraform’s `deployment_policy` and store it in Secret Manager.

Run the [API and worker](docs/workbench/operations.md#install-the-corporate-service) separately. On existing hosting, set `WB_MODE=cloud`, `WB_STORE` (Terraform’s `store` JSON), `WB_AUTH_FILE` (the mounted policy path) and `HEALTHPIPE_ROOT` (the reviewed checkout) on both services. Start them with `npm run wb:api` and `npm run wb:worker` respectively.

After applying your reviewed plan, check the destination identities and generate the app import in a private directory. The read-only verifier uses Google Cloud CLI Application Default Credentials and permission to impersonate the API and worker identities. [Run as each identity separately](infra/workbench/README.md#connect-existing-resources) if impersonation is unavailable.

```sh
umask 077
out="$(mktemp -d)"
terraform -chdir=infra/workbench output -json verification_plan > "$out/verification.json" &&
  python3 infra/workbench/verify.py "$out/verification.json" &&
  terraform -chdir=infra/workbench output -json configuration > "$out/configuration.json" &&
  echo "$out/configuration.json"
```

Resolve failed checks before training. As an administrator, open **Resources & settings → Import configuration** and select the generated `configuration.json`. Choose **Preview changes**, check affected models and unresolved references, then **Apply changes**. For later edits, export the current revisions first. [Configuration schema](public/contracts/workbench/configuration-v1.schema.json)

## Review your first run

1. In **Portfolio**, select a model and confirm its **Environment**. **Data** shows the approved training snapshot. **Configuration → Source Data** shows the publisher’s inputs. A new delivery needs its own approval before training.
2. Choose **New run**, select the dataset and pipeline, then **Review training**. Check the destination project, region, identity, input generations, output locations, trial budget and compiled resources. Review can stage a template. **Start training** submits a billable managed job, or **Request training approval** begins the configured review.
3. Open the run and follow the Vertex job link. Compare the result separately with the environment champion, previous comparable run and pipeline baseline. Inspect the sample counts, metric direction, margin and **Open model card**. For classifiers, [preview threshold choices](docs/workbench/operations.md#review-a-classifier) on the threshold split. The final test scores remain frozen.
4. Complete the gates and **Accept champion**. Under **Promotions & approvals**, compare environments and choose **Retrain in QA** if allowed. Confirm the new destination data, job and model ID. After destination approval and acceptance, **Create handoff** and use **Verify handoff** to check the downloaded JSON against the issuance record.

If a job appears stuck, **Refresh job** observes the existing execution. **Retry ingestion** rechecks the archive. **Retry training** starts a new linked attempt after a terminal failure or confirmed cancellation. See the [dashboard walkthrough](docs/screens.md) and [recovery guide](docs/workbench/operations.md#commands-evidence-and-recovery).

## Try the synthetic sandbox

This optional developer setup uses a local administrator, SQLite, local files and real local training on request. Use synthetic inputs only. Install [uv](https://docs.astral.sh/uv/) and complete the clone and `npm ci` steps above. The setup installs Python 3.12 dependencies and the [pinned pipeline checkout](workbench/setup.sh). The temporary paths below preserve any existing workspace and pipeline checkout.

```sh
export WB_ROOT="$(mktemp -d)"
export HEALTHPIPE_ROOT="$WB_ROOT/vertex-ai-pipelines"
npm run wb:setup
npm run wb:sandbox
```

Open <http://127.0.0.1:4380/> and choose **Admission risk** in Dev. Keep the same environment variables to reopen the workspace. To practice onboarding from scratch, use a new `WB_ROOT` and set `WB_EMPTY=1` on first launch. See the [local test guide](docs/workbench/operations.md#optional-local-test-harness).

## Use the original pilot on a Mac

For an assigned pilot account, follow [desktop registration](infra/workbench/CENTRAL.md#register-another-operator). From source, install the Google Cloud CLI, sign in with `gcloud auth login`, save your personal `infra/workbench/desktop.json`, run `npm ci` once and then `npm start`. The dashboard opens at <http://127.0.0.1:4380/>. Training, coordination, history and artifacts remain in GCP. The `dev`, `preview` and `wb:local` scripts launch the same client.

The desktop registration supplies a client and audience for this installation. To distribute a desktop build for a different organization, review the [client identity and audience checks](workbench/desktop.ts), [fixed API origin](server/workbench/desktop.ts) and [IAP registration](infra/workbench/CENTRAL.md#local-dashboard) together. Setting `WB_URL` only changes the hosted launcher.

## Verify and operate

- [Bounded live verification](docs/workbench/operations.md#bounded-live-verification) runs against configured test resources and can incur GCP charges.
- [Managed retraining and score checks](docs/workbench/readiness.md), [acceptance evidence](docs/workbench/acceptance.md) and the [quality review](docs/workbench/quality.md) describe synthetic results and their limits.
- [Monitoring](infra/workbench/MONITORING.md) covers worker health, Firestore errors and catalog delays.
- [Synthetic monthly feeds](infra/workbench/monthly/README.md) and [published JSON contracts](public/contracts/workbench) provide examples for data publishers and reviewers.
