# Central GCP installation

The central project is [foundation-main-42jk](https://console.cloud.google.com/home/dashboard?project=foundation-main-42jk) in `us-central1`, project number `80370555658`. Use the [central configuration](central.tfvars.json) explicitly. The CLI default project need not change.

## Deployment location

The workbench has its own Terraform state, registry, service accounts, Secret Manager policy, BigQuery dataset and Firestore database. The pre-existing Pulumi state and analytics dataset are outside this deployment. The application and query jobs use `foundation-main-42jk`. The synthetic Dev, QA and Production routes share `ml-lifecycle-dev` for Vertex AI and the regional metadata store. Each route has separate runtime identities and private, versioned input and output buckets. The separate QA and Production GCP projects are outside this installation. The unbilled `ml-lifecycle-central` project is unused.

```sh
export P=foundation-main-42jk
export REGION=us-central1
```

## Local dashboard

Run `npm ci` once and `npm start` from the app directory with Node 22.13+ and the Google Cloud CLI signed in as the registered user. On macOS the launcher opens your default browser. The dashboard listens only on <http://127.0.0.1:4380/>. Keep the process running while using it. An already running background session on this Mac can be stopped with `tmux -L model-lifecycle send-keys -t workbench C-c`. A fresh start issues a new browser session.

The local Node process serves compiled assets and forwards only workbench requests to the fixed HTTPS origin of lifecycle-api. It never starts a worker, opens SQLite or reads training data. A one-time fragment expires after two minutes and is removed from the URL before the UI mounts. The browser receives an HttpOnly session cookie. Google tokens stay in server memory. Use this on a trusted single-user machine. Do not publish or forward the loopback port.

### Register another operator

Start with a viewer grant limited to the requested model and environment for a walkthrough. Contributor access also permits billable training, acceptance and issuance when the configured gates allow them. The current synthetic bindings have no required approval. Review the applicable data publications, quality thresholds, guardrails, approval roles and separation of duties before authorizing any real workload.

1. Give the person named IAP access and the intended application roles. In the private service tfvars add a top-level `desktop_clients` map such as `{"lifecycle-desktop-reviewer":"user:reviewer@example.com"}`. Use one dedicated keyless client per person. Review and apply the full plan with both variable files. Terraform grants only [OpenID token creation](https://docs.cloud.google.com/iam/docs/service-account-permissions) on that client and IAP access to this service.
2. Obtain the numeric client uniqueId using `gcloud iam service-accounts describe CLIENT@foundation-main-42jk.iam.gserviceaccount.com --format='value(uniqueId)'`. In the Secret Manager policy, add a `desktopClients` map from `accounts.google.com:CLIENT_ID` to the exact existing human `accounts.google.com:USER_ID`. Give the client no application grants. Deploy the reviewed new policy version on both workloads. IAP verifies the client, then the API verifies the signed Google CLI user ID against the mapping. Both the desktop and web sessions use the same human subject and audit history. Remove the mapping and IAM bindings when revoking desktop access.
3. Give the recipient their own `desktop.json` containing only `{"client":"lifecycle-desktop-reviewer","audience":"IAP_OAUTH_CLIENT_ID"}`. Replace both values with the assigned client name and the public OAuth client ID from this service’s IAP settings for the [ID token audience](https://docs.cloud.google.com/iap/docs/authentication-howto). The file goes in `infra/workbench/` inside the extracted package or source tree. No client secret or private key is needed.
4. To verify the dashboard, run `npm run build`, then `npm run wb:desktop` with Chrome installed and port 4381 available. This separate session leaves the dashboard on 4380 running. The central test requests a Dev preflight and reads history. It requires contributor access to admission. To test only the authentication boundary, run `node --import tsx --test tests/corporate/{desktop,gcp}.test.ts`.

### Package the desktop app

From the repository root after `npm ci`, run `npm run wb:package` with the system `zip` utility installed. The command builds the workbench and launcher in a new temporary directory, checks the first launch without a registration, and prints the ZIP path under `releases/` and its SHA-256. Use the ZIP and the recipient's separate two-field registration. The ZIP contains the [sign-in guide](../../docs/workbench/desktop.md) and all Node dependencies needed at runtime. Keep the checkout, operator files, policies, Terraform plans, credentials and personal registration private. The ZIP gives no cloud permissions by itself.

To test the actual archive, extract a trusted build to a private temporary folder. Put your own registration in its `infra/workbench/` directory. From the source repository run `npm run wb:desktop -- /absolute/path/to/model-lifecycle-desktop`. This exercises the bundled launcher and browser assets against GCP using the contributor check above. Keep the original ZIP unchanged. For a viewer, have the recipient follow **First review** in the guide with their own sign-in. Confirm the role and scope before enabling additional actions.

## Existing installation

Use the existing protected GCS backend. From the repository root on a fresh checkout, copy the example backend file once and initialize with the deployed bucket and prefix. Never apply a bare central plan against this backend. The full configuration includes the service override and registered synthetic publication pins. These operator-owned files are ignored by Git. The identity policy is held in Secret Manager.

```sh
cp -n infra/workbench/examples/backend.tf.example infra/workbench/backend.tf
terraform -chdir=infra/workbench init -backend-config="bucket=$P-lifecycle-tfstate" -backend-config='prefix=workbench/central'
terraform -chdir=infra/workbench plan -var-file=central.tfvars.json -var-file=service.tfvars.json
```

`npm run wb:cloud` checks deployment status and IAP configuration before opening the deterministic HTTPS origin. A 502 from IAP with an empty OAuth client requires the one-time Google console step in [Identity-Aware Proxy](https://console.cloud.google.com/security/iap?project=foundation-main-42jk). In **Applications**, find **lifecycle-api**. Use **Actions → ⋮ → Settings → Custom OAuth**. Configure external consent if prompted, then choose **Auto Generate Credentials → Save**. The Cloud Run policy editor only lists principals and access levels. See [Google’s IAP instructions](https://docs.cloud.google.com/iap/docs/custom-oauth-configuration). Keep Cloud Run authenticated. Browser access and service health are independent.

## Prepare a fresh installation

Run the following from the repository root. The commands use the CLI for deployment. Cloud Build builds the image, Cloud Run hosts the application and continuously running worker, and Vertex AI runs training. The catalog uses BigQuery dataset `lifecycle` and Firestore Native database `lifecycle`. The bootstrap defines a new isolated synthetic Dev route in the existing Dev project. It grants no access to previously published Dev, QA or Prod data. Add approved execution routes and publications with the [operator guide](README.md) before onboarding real models.

```sh
bash infra/workbench/check-central.sh
python3 infra/workbench/cloud-build.py --check
```

These checks create no GCP resources. Both Terraform plans use an isolated directory and a nonfunctional provider token. The second uses a fixture digest and test identity. Never apply either check plan. The staging check creates a temporary package from the application source allowlist and the pinned Healthpipe Git bundle. It checks out no patient data and submits no build.

Follow the [state setup](README.md#state-and-authorization) with a private bucket in the foundation project. Use a dedicated prefix. The state bucket is independent of the application's input, output and build buckets. For a fresh installation only, with no existing backend configuration, initialize it as follows.

```sh
# Both projects have service enablement managed outside this Terraform root.
gcloud services enable firestore.googleapis.com cloudbuild.googleapis.com --project="$P"
gcloud storage buckets create "gs://$P-lifecycle-tfstate" --project="$P" --location="$REGION" --uniform-bucket-level-access --public-access-prevention
gcloud storage buckets update "gs://$P-lifecycle-tfstate" --versioning
cp -n infra/workbench/examples/backend.tf.example infra/workbench/backend.tf
terraform -chdir=infra/workbench init -backend-config="bucket=$P-lifecycle-tfstate" -backend-config='prefix=workbench/central'
terraform -chdir=infra/workbench plan -var-file=central.tfvars.json -out=foundation.tfplan
terraform -chdir=infra/workbench show foundation.tfplan
```

Review resource owners, scoped role bindings and new resource names. The first plan should create infrastructure only. Do not use this foundation-only plan on a running installation, where omitting the application override would remove the service and worker.

```sh
terraform -chdir=infra/workbench apply foundation.tfplan
python3 infra/workbench/cloud-build.py
python3 infra/workbench/build-healthpipe.py
```

The dedicated builder can read the build bucket, write build logs and publish images to the new Docker repository. The submitting identity needs permission to act as this builder. Use the full digest from the successful build. The Healthpipe build takes only the pinned Git archive paths for three trainers and the renderer. Both builds use the dedicated builder. The app image check rejects missing cloud settings, local-mode startup and emulator configuration.

## Check the installed API and coordinator

Run `python3 infra/workbench/check_release.py` after a deployment from this workspace. Use the same initialized Terraform backend and the private `service.tfvars.json` that pinned the image. The command uses your current gcloud session to read the Cloud Run [service](https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.services) and [worker pool](https://docs.cloud.google.com/run/docs/reference/rest/v2/projects.locations.workerPools). It compares both observed generations, allocations, runtime accounts, commands, image digests, store settings and policy version with the reviewed installation. It also checks that the API requires IAP and that the pool has the expected positive instance count.

The installed configuration uses the entire latest revision for each workload. During rollout a partial allocation will fail this check. Inspect the revision status and wait for reconciliation before repeating the read. A digest, account, store or policy mismatch after reconciliation needs a review of the deployment and Terraform workspace. The command never reads a secret payload or starts a job. Follow it with `npm run wb:desktop` for an authenticated check through the application. The separate [managed procedure](../../docs/workbench/readiness.md#reproduce-the-checks) verifies the actual publications, catalog and issued models.

## Check and register the synthetic routes

Run the following with the immutable workbench image reference and the successful Healthpipe Cloud Build ID. These one-off Cloud Run jobs execute under the dedicated identities, using a single task and zero retries. The publication is create-only. On subsequent releases reuse the pinned receipt. Do not run a second publication into an occupied prefix.

```sh
python3 infra/workbench/cloud-check.py api --image "$IMAGE"
python3 infra/workbench/cloud-check.py worker --image "$IMAGE"
python3 infra/workbench/cloud-check.py publish --image "$IMAGE" --route test-dev
python3 infra/workbench/cloud-check.py publish --image "$IMAGE" --route test-qa
python3 infra/workbench/cloud-check.py publish --image "$IMAGE" --route test-prod
python3 infra/workbench/prepare-dev.py "$HEALTHPIPE_BUILD" "$DEV_GENERATION" \
  --qa-generation "$QA_GENERATION" --prod-generation "$PROD_GENERATION" >infra/workbench/registration.next.json
```

Run the publishers only for a new approved synthetic installation. Each publishes to a distinct environment using its own account. On an existing installation read the exact publication generations in the [managed verification record](../../docs/workbench/readiness.md) and skip publishing. Omit the QA and Production flags only for a Dev-only test installation. Keep the reviewed registration until the next file has passed validation. Replace the generated file after review. Do not import the single-operator synthetic policy into a corporate environment.

In the dashboard, preview the import. Check the three destination profiles, service identities and version-pinned datasets. Review the list of models affected by shared profile changes. Apply the same preview hash and check preflight for every binding. The routes in this installation share a GCP project and quota. They use independent bucket IAM. A configured prefix alone does not isolate environments.

Use `registration_file = "registration.generated.json"` together with the service override on all subsequent plans. Review the generation pins and image digests. The registry allowlist must match these exact digests in the Secret Manager policy. Refresh the output with the new registration before preparing the secret. For the very first deployment only, apply the reviewed plan with the registration file before adding the application image.

## Protect the service

The following procedure is for initial setup. On an existing installation, retain the current operator grants and add a secret version only for a reviewed policy change. Do not recreate the secret.

For the first operator, set `ADMIN_EMAIL` and `ADMIN_ID` to the approved Google account email and its numeric Google subject ID. `IMAGE` must include the repository and SHA-256 digest. The gateway verifies the browser and the API independently verifies the [signed IAP JWT](https://docs.cloud.google.com/iap/docs/signed-headers-howto), including audience and active subject grants. The Google account address in IAP IAM alone cannot grant an application role. Use the [deterministic service origin](https://docs.cloud.google.com/run/docs/triggering/https-request) for browser requests.

```sh
set -eo pipefail
umask 077
: "${ADMIN_EMAIL:?}" "${ADMIN_ID:?}" "${IMAGE:?}"
terraform -chdir=infra/workbench output -json deployment_policy |
  jq --arg sub "accounts.google.com:$ADMIN_ID" '. + {
    issuer:"https://cloud.google.com/iap",
    audience:"/projects/80370555658/locations/us-central1/services/lifecycle-api",
    origin:"https://lifecycle-api-80370555658.us-central1.run.app",
    jwksUri:"https://www.gstatic.com/iap/verify/public_key-jwk",
    subjects:{($sub):[]},
    grants:[{subject:$sub,role:"administrator",model:"*",environment:"*"}],
    gitHosts:["github.com"]
  }' >infra/workbench/auth.json
gcloud secrets create lifecycle-policy --project="$P" --replication-policy=automatic
VERSION="$(gcloud secrets versions add lifecycle-policy --project="$P" --data-file=infra/workbench/auth.json --format='value(name.basename())')"
jq --arg image "$IMAGE" --arg version "$VERSION" --arg admin "user:$ADMIN_EMAIL" \
  '{application:(.application + {image:$image,auth_secret:"lifecycle-policy",auth_version:$version,iap_members:[$admin]})}' \
  infra/workbench/central.tfvars.json >infra/workbench/service.tfvars.json
terraform -chdir=infra/workbench plan -var-file=central.tfvars.json -var-file=service.tfvars.json -var=registration_file=registration.generated.json -out=service.tfplan
terraform -chdir=infra/workbench show service.tfplan
```

Review the plan. Only the IAP service agent should have the Cloud Run invoker grant. The access list must contain only intended principals. Apply the reviewed plan.

```sh
terraform -chdir=infra/workbench apply service.tfplan
```

This project has no organization. [Google's first IAP setup](https://docs.cloud.google.com/run/docs/securing/identity-aware-proxy-cloud-run) may require configuring the OAuth client in the Cloud Run console. Use the IAP Applications settings described above if the service lacks a client. Keep authentication required. Do not grant public invocation.

After deployment, `npm run wb:cloud` resolves the service and opens the browser. Verify sign-in, check the identity and catalog in **Your permissions**, and verify that an unauthenticated browser must sign in before reaching the dashboard. On an empty installation import the reviewed Terraform `configuration` output through **Resources**. Verify actual permissions and run the [bounded synthetic cloud checks](README.md#synthetic-qualification) before approving a model. Changes to grants, images or routes require a fresh reviewed policy version and an updated service plan for both workloads.

## One-time operator onboarding without an open browser

For an empty installation the deployer may instead run `onboard-dev.sh` as a single-task Cloud Run job. It accepts only the pinned synthetic Dev configuration from the remote Terraform outputs. It cannot overwrite an existing portfolio. It verifies a Google-issued workload ID token against a separate bootstrap policy version. Never configure this version on the interactive service or coordinator. Operator access to create arbitrary jobs as the API account is privileged. Limit it to deployment administrators.

Create a temporary version from the reviewed allowlist and current IAP policy, giving the bootstrap job only its own numeric service account subject. Keep the live API and worker pinned to the original IAP version. Do not use `latest`.

```sh
cd infra/workbench
SUBJECT="$(gcloud iam service-accounts describe "lifecycle-api@$P.iam.gserviceaccount.com" --project="$P" --format='value(uniqueId)')"
jq --arg sub "$SUBJECT" '.issuer="https://accounts.google.com" |
  .audience=(.origin + "/bootstrap-dev") | .jwksUri="https://www.googleapis.com/oauth2/v3/certs" |
  .subjects={($sub):[]} | .grants=[{subject:$sub,role:"administrator",model:"*",environment:"*"}]' auth.json |
  gcloud secrets versions add lifecycle-policy --project="$P" --data-file=-
```

Set `BOOTSTRAP_VERSION` to the new numeric version. The first command prints a unique job name. Inspect its Cloud Logging preview, including every proposed change and unresolved reference. Pass only the reviewed hash to the second invocation. Both jobs delete their own job definition after execution. Retain the redacted results. Disable the one-time policy version after verification.

```sh
export BOOTSTRAP_VERSION
bash onboard-dev.sh
gcloud logging read "resource.labels.job_name=\"$JOB\" AND jsonPayload.preview.hash:*" --project="$P" --format=json
bash onboard-dev.sh "$REVIEWED_HASH"
gcloud secrets versions disable "$BOOTSTRAP_VERSION" --secret=lifecycle-policy --project="$P"
```

The import starts no training, creates no champion and grants no interactive access. Each preflight checks publication pins, identities, storage, configuration and template compilation. An actual Vertex job is separate. Confirm that the worker projects the import into `lifecycle.wb_current_v1` and that `lifecycle.wb_conflicts_v1` is empty.

## Current verification

The Mac dashboard uses a signed Google user identity and the IAP desktop client. Secret Manager policy version 5 adds the reviewed resource scopes for `test-qa` and `test-prod` alongside `test-dev`. All three are synthetic routes in `ml-lifecycle-dev`. The [managed training and retraining review](../../docs/workbench/readiness.md) records the deployed images, service account checks and verification results. The [monthly publisher](monthly/README.md) supplies a separately registered synthetic report in Dev.

For a release, run `python3 infra/workbench/cloud-build.py` at the repository root. After the image checks pass, update the digest in `application.image` in the ignored service override. Keep its other settings unchanged. Plan with **both** variable files, save the plan with `-out=release.tfplan`, check the addresses, actions, identities and image digests, then apply that exact plan. Confirm the service and worker pool both reached the intended ready revision and run the same plan again to check for drift. See [the operating guide](../../docs/workbench/operations.md) for checks against the working dashboard.

## Initial installation evidence on 13 December 2026

[Deployment checks](../../docs/workbench/evidence/foundation.json) include Cloud Build IDs, image pins, deployment revisions, workload permission results, the synthetic publication generation, preflight results and a BigQuery readback. The final Terraform plan reported no changes. Both Cloud Run startup and liveness probes succeeded. The initial operator impersonation check returned 403. Running the checks as the actual Cloud Run service accounts passed all 18 checks without granting operator impersonation. The temporary onboarding job policy was disabled after import.

All three synthetic Dev models passed preflight. The worker delivered 13 unique events from Firestore into the BigQuery catalog. No conflict was present in the canonical view. The interactive service uses IAP with one named Google account and Secret Manager policy version 2. Browser access was blocked at IAP by an unconfigured OAuth client. No Vertex job, model acceptance, handoff or user session was created in this deployment check.
