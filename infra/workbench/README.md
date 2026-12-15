# Workbench infrastructure

For the dedicated GCP project, use the [central installation guide](CENTRAL.md). The generic examples below retain support for other projects and trusted gateways.

Run commands from the application directory. This root is independent of the original environment workspaces. Keep the original hierarchy, training jobs, model records and buckets under their existing owners. Terraform 1.9 through 1.x and the locked Google 7.46.2 providers are supported.

The [common example](examples/common.tfvars.example) binds admission and future-state models to shared routes. Utilization uses a dedicated execution project and an artifact bucket in a different project. Every route declares its input project explicitly. Dev, QA and Production use separate service accounts and private buckets. The dedicated project shares one concurrency allowance in a region. The central catalog, Firestore and query job project stay constant. Labels allocate costs in reports. The execution project owns Vertex billing and quota.

**The example names, all-zero digests, generation 0 and placeholder row counts are plan fixtures.** They are intentionally unusable as live publication or image evidence. Use the actual publishing team's metadata. [Synthetic qualification](#synthetic-qualification) explains how to replace the fixture pins for an isolated test.

## Validate without changing cloud resources

```sh
npm ci
bash infra/workbench/check.sh
```

The check copies the Terraform source into a new temporary directory and initializes locked providers. It runs formatting, validation and independent attach and provision plans with and without monitoring using a nonfunctional test token. It checks actual worker event routing, rejects invalid thresholds, channel scopes and cross-environment buckets, runs read-only verifier tests and imports the baseline plan outputs into the application. It never reads a deployed Terraform state. Live permissions require a separate check.

## Operational monitoring

[Configure worker and Firestore alerts](MONITORING.md) using existing notification channels. Policies cover coordination failures, catalog delays, projection failures, quarantine, worker probe silence and Firestore errors. The [monitoring example](examples/monitoring.tfvars.example) enables only the selected groups. Attach exports expected policy settings for read-only verification.

## State and authorization

Use a **different state path for each independently owned installation**. Keep attach state separate from provision state. Switching provision to attach in the same state would propose removing resource ownership. Use a private, versioned GCS state bucket and restrict read, lock and write access to the deployment identity. State can contain project hierarchy, model metadata and identity references. Keep secrets outside Terraform.

```sh
cp infra/workbench/examples/backend.tf.example infra/workbench/backend.tf
cp infra/workbench/examples/state.hcl.example infra/workbench/state.hcl
# Edit the local state.hcl to name an existing private state bucket and unique prefix.
terraform -chdir=infra/workbench init -backend-config=state.hcl
```

For a new local test workspace omit the backend files and run `terraform -chdir=infra/workbench init`. For an intentional backend move take an encrypted backup, lock the source state and run `terraform init -migrate-state` in this root. Keep untracked operator configuration and state outside source control.

Configure ADC with an authorized workload identity or deployment principal. Identity creation needs scoped IAM administration in the specified projects. Project creation is opt-in through `create_projects` with a project ID, name, billing account and exactly one organization or folder. Leave it empty to use existing projects. A key reference assumes a preauthorized regional key and the corresponding Google service agent grants. Network peering, Shared VPC grants, organization policy and connectivity to the corporate gateway remain under the network owner's control. An external runner account additionally needs the organization's permission for cross-project service-account use.

## Connect existing resources

1. Copy `examples/common.tfvars.example` and `examples/attach.tfvars.example` into operator-owned files named `resources.tfvars` and `mode.tfvars` under this root. Set the actual existing names, account IDs, locations, storage owners and publication paths. An optional `runner_project`, `evaluator_project` or `submitter_project` overrides the account-owning project. The route's execution project remains unchanged.
2. Attach expects the named Firestore Native database, the central dataset with the [versioned schema](../../docs/catalog.md), the default regional Vertex metadata store, private buckets, service accounts and Docker and KFP repositories. The owner can install the reviewed SQL using `python3 bigquery/workbench/schema.py --catalog PROJECT.DATASET > /tmp/catalog.sql`. Review that DDL before use. It creates a missing raw table and replaces versioned views. Attach itself issues no DDL, grants, project adoption or resource changes.
3. Supply a reviewed `registration_file` relative to this root. Set it to `null` when registering profiles before publications exist. Registration contains the application's model, pipeline and dataset records and one route selection per model/environment binding. Existing policies can restrict allowed overrides.
4. Keep `verify_existing` enabled for a real attach. Terraform looks up the named projects, identities, buckets, catalog views and repositories. Review the resulting plan. Attach must contain zero resource changes. Applying an attach plan records the requested outputs in its own state.
5. Run the read-only identity check below. A successful reference lookup does not establish that an impersonated evaluator can read production objects.

```sh
terraform -chdir=infra/workbench plan -var-file=resources.tfvars -var-file=mode.tfvars -out=workbench.tfplan
terraform -chdir=infra/workbench show workbench.tfplan
terraform -chdir=infra/workbench apply workbench.tfplan
terraform -chdir=infra/workbench output -json verification_plan > /tmp/wb-verification.json
python3 infra/workbench/verify.py /tmp/wb-verification.json
```

The verifier uses the gcloud application-default credential and short-lived impersonation of the configured API and worker. It checks database and dataset references, table permissions, query billing permissions, runner delegation, job permissions, input and output IAM, cross-environment access, regional ownership and manifest and template generation hashes. It also checks operator visibility of configured Docker digests, networks and primary encryption keys. When operator impersonation is unavailable, run under each actual application identity with `--as-current api` and `--as-current worker`. The latter commands cover each identity's checks. They skip operator-only lookups. The script never issues a training request, grants permissions or reads patient tables. A conditional grant on a particular object or the ability of a runtime to pull an image still requires managed verification.

## Provision an isolated installation

1. Create the same two operator files with `examples/provision.tfvars.example` as the mode starting point. Use globally unique test names. Omit application `image`, `gateway`, `auth_secret` and `auth_version` for the first pass. Set `registration_file = null` until real publication and image pins are available. Enable `enable_services` only if this installation owns API enablement. Existing projects retain their names and hierarchy.
2. Each route creates a private versioned artifact bucket. A test-only input bucket requires `create_synthetic_data_bucket = true`. For publisher-owned data keep that option false. The publisher grants the runner and evaluator read access. Set `manage_publisher_reader_iam` only when this installation is authorized to own those individual grants. Set `create_metadata_store` only for a project and region without a default store. Routes sharing a region and project must agree on its ownership and concurrency limit.
3. Review the plan and apply it with the same commands as above. This creates the single operational database with point-in-time recovery and deletion protection, the shared catalog, IAM, isolated storage and registries. Existing managed resources stay outside state. To adopt a resource intentionally, agree on a single owner, back up both states, remove the old ownership without deleting the resource and use the exact provider import ID. For example, `terraform -chdir=infra/workbench import -var-file=resources.tfvars -var-file=mode.tfvars 'google_storage_bucket.private["shared-dev/artifacts"]' BUCKET_NAME`. Require a no-replacement plan before applying any subsequent changes.
4. Publish reviewed worker images through the chosen registry process. Build the application with its pinned external Git source. Run the following build after setting `APP_IMAGE` to a test registry tag. Publish through the authorized builder and resolve the immutable digest for Terraform.
5. Register publications, policies and images. Regenerate outputs before assembling the gateway policy. Add the owned `application.image` digest, internal gateway service-account principal, existing Secret Manager policy name and numeric `auth_version` in the mode file. Review and apply a second plan. This starts a private Cloud Run API and a separately scheduled [Cloud Run worker pool](https://cloud.google.com/run/docs/deploy-worker-pools). The worker has no public ingress. A positive manual instance count keeps coordination active without a browser. The two processes use `/healthz` and `/readyz`.

```sh
BUILD_CONTEXT="$(mktemp -d)"
git -C ../vertex-ai-pipelines bundle create "$BUILD_CONTEXT/source.bundle" HEAD
docker buildx build --platform linux/amd64 --build-context "pipeline=$BUILD_CONTEXT" \
  --build-arg "HEALTHPIPE_COMMIT=$(git -C ../vertex-ai-pipelines rev-parse HEAD)" \
  --tag "$APP_IMAGE" --load .
```

Use the pinned source commit that produced the qualified images. Additional vetted checkouts can be packaged into the application image. Set `application.runtimes` to a map of exact `https://host/group/repo@COMMIT` identities and read-only checkout paths. The runtime map is passed to both processes. Discovery never grants execution authority.

## IAM and data boundaries

| Principal | Grants and constraints |
| --- | --- |
| API and coordinator | [Database-scoped Firestore user](https://cloud.google.com/firestore/docs/manage-databases#access_control), central catalog reader, query-project job user and token creation on each named evaluator and submitter. Only the coordinator can write the raw catalog table. |
| Submitter | Vertex create, observe and cancel, metadata store read and delegation to exactly the assigned runtime account. |
| Runner | Regional metadata access, image read, input read and artifact read/create within its route. Conditional object updates cover the KFP scratch path and Healthpipe's mutable state, inventory and event markers. |
| Evaluator | Input and artifact read, bucket metadata, owning project lookup and create-only outputs for resolved configuration, template and scoring evidence. |
| Gateway | Invocation of the private API. The API verifies a short-lived signed assertion and current scoped grants. |
| Optional synthetic publisher | Set `synthetic_publisher` to a test service-account principal for read/create on the explicitly created input buckets only. |

Isolation uses distinct service accounts and buckets across routes. A route is the trusted sharing unit for models in one environment. Choose a separate route for stricter isolation. Prefixes organize outputs inside a route. The runner's conditional overwrite right is limited because Healthpipe replaces active markers with generation preconditions. A blanket retention lock on the active output bucket can block training completion. Soft-delete retention and object versioning are enabled. Control deletion of historical generations separately. The credential used by the dashboard never becomes a browser-side cloud credential.

## Gateway and import

Start from [gateway.json](examples/gateway.json) and replace the synthetic issuer, audience, JWKS endpoint, browser origin, subject directory and grants. The gateway authenticates users, removes any incoming assertion header, sends its own signed assertion as `X-Workbench-Assertion` and invokes the private service as the approved gateway account. Group claims must match active directory grants. Supply credentials only through the configured secret mechanism. Optional `application.git_secrets` maps aliases to Secret Manager name and numeric version. Those repository-specific JSON credentials are mounted on the API only. The output contains file references.

```sh
umask 077
terraform -chdir=infra/workbench output -json deployment_policy > /tmp/wb-locations.json
jq -s '.[0] * .[1]' "$GATEWAY_POLICY" /tmp/wb-locations.json > /tmp/wb-policy.json
terraform -chdir=infra/workbench output -json configuration > /tmp/wb-configuration.json
export WB_STORE="$(terraform -chdir=infra/workbench output -json store)"
```

Review the image and resource allowlist. Store the merged policy in the named Secret Manager version outside Terraform. Reissue and roll out a new policy version to both processes when entitlements change. For already managed hosting set `WB_MODE=cloud`, `WB_STORE`, `WB_AUTH_FILE` and `HEALTHPIPE_ROOT` on both processes, then run `npm run wb:api` and `npm run wb:worker` independently.

Sign in as an authorized administrator. Open **Resources & settings → Import configuration**, select the configuration JSON and click **Preview changes**. Resolve missing references, inspect affected models and apply. The generated records are initial revisions. Later edits use the exported current revisions. Keep the original pins in historical evidence.

## Synthetic qualification

Run only against the approved, isolated test deployment. Use the upstream team's manifest for all real data. The publisher below accepts its own generated data only. Give it the test publisher identity and the configured test data root for each route.

```sh
mkdir -p "$RECEIPTS"
../vertex-ai-pipelines/.venv/bin/python workbench/runtime/publish_synthetic.py \
  --environment "$ENVIRONMENT" --data-project "$DATA_PROJECT" --destination "$DATA_ROOT" \
  > "$RECEIPTS/$ROUTE.json"
python3 infra/workbench/materialize.py --images "$IMAGE_INVENTORY" --publications "$RECEIPTS" \
  > infra/workbench/registration.generated.json
```

The example has six route IDs. Provide one receipt per route. The image inventory is JSON with a full approved Git `commit` and the four immutable Docker references keyed by `simple_classification`, `simple_multiclass_classification`, `simple_regression` and `nbconvert`. Set `registration_file` to `registration.generated.json`, review the plan, apply and regenerate the policy and import outputs. Each destination must have its own approved publication and split identity. Never pass an earlier environment's patient assignments.

For a precompiled graph add an optional `templates` object to the image inventory. Each key is an entry point. Each value contains a generation-pinned GCS `templateUri` and lowercase 64-character `templateSha256`. Grant the authorized evaluator read access to that specific template. The `deployment_policy.allowedTemplates` output lists the distinct supplied digests. The deployment owner must review those pins independently and publish the updated identity policy before importing the registration. A changed template requires a fresh digest review. Source compilation needs no precompiled graph entry.

Run the [catalog verification](../../docs/catalog.md#verification) in its own test database and dataset. Run `npm run wb:live -- /secure/path/live.json` against the deployed gateway with an isolated model and restrictive project and bucket lists. Real cloud acceptance must include the provider's job receipts and catalog visibility. A plan cannot establish those outcomes.

## Recovery and cleanup

A catalog backlog is recoverable using the [reconciliation command](../../docs/catalog.md#recovery). Keep the authority, environment versions and catalog protected while investigating IAM failures. For private deployment startup failures check the secret mount, numeric version, account grants, gateway ingress and database-scoped access. For train failures check marker write conditions, region, execution quota and cross-project service-agent image access. Consult [Vertex's granular account guidance](https://cloud.google.com/vertex-ai/docs/pipelines/configure-project) and [Cloud Storage preconditions](https://cloud.google.com/storage/docs/request-preconditions).

This root protects persistent resources and disables forced bucket deletion. It never cleans external publisher data. For a retired test installation stop new requests, wait for work to settle, export the required evidence and state backup, then obtain owner approval to remove protection on the specific test-only addresses. Inspect the destroy plan for any non-test IDs before proceeding. Use separate retention controls for existing installations and shared resources.
