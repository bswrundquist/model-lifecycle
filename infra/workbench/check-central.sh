#!/bin/bash
# Inspect deployment plans only. Never start an application or open a live state.
set -euo pipefail
cd "$(dirname "$0")"
export GOOGLE_OAUTH_ACCESS_TOKEN=invalid-offline-token TF_IN_AUTOMATION=1
unset GOOGLE_APPLICATION_CREDENTIALS GOOGLE_CREDENTIALS GOOGLE_IMPERSONATE_SERVICE_ACCOUNT TF_CLI_ARGS TF_CLI_ARGS_plan TF_DATA_DIR TF_WORKSPACE
workspace="$(mktemp -d)"
trap 'rm -rf "$workspace"' EXIT
root="$workspace/infra/workbench"
mkdir -p "$root" "$workspace/bigquery"
cp {attach,catalog,desktop,iam,main,monitoring,output,services,variables,versions}.tf .terraform.lock.hcl central.tfvars.json "$root"
cp -R ../../bigquery/workbench "$workspace/bigquery/"
opts=()
if test -d "$PWD/.terraform/providers"; then opts+=("-plugin-dir=$PWD/.terraform/providers"); fi
cd "$root"
terraform init -input=false -lockfile=readonly -no-color ${opts[@]+"${opts[@]}"} >/dev/null
terraform validate -no-color
jq '.application += {image:("us-central1-docker.pkg.dev/foundation-main-42jk/lifecycle-images/workbench@sha256:" + ("1"*64)), auth_secret:"lifecycle-policy", auth_version:"1", iap_members:["user:tester@example.invalid"]}' central.tfvars.json >service.tfvars.json
for phase in central service; do
  terraform plan -input=false -no-color -refresh=false -var-file="$phase.tfvars.json" -out="$phase.tfplan" > "$phase.log"
  terraform show -json "$phase.tfplan" > "$phase.json"
  grep '^Plan:' "$phase.log"
  jq -e '
    [.resource_changes[] | .change.after as $r | select(
      .change.actions != ["create"] or
      ($r.project != null and $r.project != "foundation-main-42jk" and $r.project != "ml-lifecycle-dev") or
      ($r.member == "allUsers" or $r.member == "allAuthenticatedUsers") or
      ($r.role == "roles/owner" or $r.role == "roles/editor")
    )] | length == 0' "$phase.json" >/dev/null
done
jq -e '
  [.resource_changes[] | select(.type=="google_cloud_run_v2_service" or .type=="google_cloud_run_v2_worker_pool") | .change.after] as $services |
  ($services|length)==2 and
  all($services[]; any(.template[0].containers[0].env[]; .name=="WB_MODE" and .value=="cloud")) and
  any($services[]; any(.template[0].containers[0].env[]; .name=="WB_MONTHLY_REPORTS" and
    (.value|fromjson|length)==3 and (.value|fromjson|all(.[]; .environment=="dev" and (.uri|contains("/synthetic/dev/encounters-v1/")))))) and
  any($services[]; all(.template[0].containers[0].env[]; .name!="WB_MONTHLY_REPORTS")) and
  any($services[]; .iap_enabled==true and .invoker_iam_disabled!=true) and
  any(.resource_changes[]; .type=="google_iap_web_cloud_run_service_iam_member" and .change.after.member=="user:tester@example.invalid") and
  any(.resource_changes[]; .type=="google_cloud_run_v2_service_iam_member" and
    (.change.after.role=="roles/run.invoker") and (.change.after_unknown.member==true)) and
  .planned_values.outputs.store.value.kind=="cloud" and
  .planned_values.outputs.store.value.catalogProject=="foundation-main-42jk" and
  .planned_values.outputs.store.value.project=="foundation-main-42jk" and
  .planned_values.outputs.configuration.value.profiles[0].settings.project=="ml-lifecycle-dev" and
  all($services[]; .project=="foundation-main-42jk")
' service.json >/dev/null
jq '.application.iap_members=["allUsers"]' service.tfvars.json > denied.tfvars.json
if terraform plan -no-color -input=false -refresh=false -var-file=denied.tfvars.json >negative.log 2>&1; then exit 1; fi
grep -q 'Only named user and group principals' negative.log
jq '.monthly_reports.encounters.generation="0"' service.tfvars.json > denied.tfvars.json
if terraform plan -no-color -input=false -refresh=false -var-file=denied.tfvars.json >negative.log 2>&1; then exit 1; fi
grep -q 'Monthly reports require a synthetic Dev route' negative.log
echo 'Central plans passed, including IAP access restrictions.'
