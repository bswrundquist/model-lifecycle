#!/bin/bash
# One-time, empty installation only. Use the browser for later edits.
set -euo pipefail
cd "$(dirname "$0")"
project=$(jq -r .application.project central.tfvars.json)
region=$(jq -r .application.region central.tfvars.json)
account=$(jq -r .application.api_account central.tfvars.json)
image=$(jq -r .application.image service.tfvars.json)
[[ "$image" =~ ^us-central1-docker.pkg.dev/foundation-main-42jk/lifecycle-images/workbench@sha256:[a-f0-9]{64}$ ]]
[[ "${BOOTSTRAP_VERSION:-}" =~ ^[1-9][0-9]*$ ]]
job="lifecycle-onboard-$(openssl rand -hex 5)"
flags=(--project "$project" --region "$region" --quiet)
temp=$(mktemp -d)
trap 'rm -f "$temp/env.json"; rmdir "$temp"' EXIT
terraform output -json configuration >"$temp/import.json"
terraform output -json store >"$temp/store.json"
jq -n --arg hash "${1:-}" --slurpfile store "$temp/store.json" --slurpfile input "$temp/import.json" \
  '{WB_MODE:"cloud",WB_AUTH_FILE:"/etc/workbench/auth.json",WB_STORE:($store[0]|tojson),WB_DEV_IMPORT:($input[0]|tojson),WB_COMMIT:$hash}' >"$temp/env.json"
rm "$temp/import.json" "$temp/store.json"
echo "$job"
gcloud run jobs create "$job" "${flags[@]}" --image "$image" --command=node \
  --args="^~!~^--import~!~tsx~!~--input-type=module~!~-e~!~$(cat onboard-dev.mjs)" \
  --env-vars-file="$temp/env.json" --set-secrets="/etc/workbench/auth.json=lifecycle-policy:$BOOTSTRAP_VERSION" \
  --service-account "$account@$project.iam.gserviceaccount.com" --cpu=2 --memory=4Gi --task-timeout=600s --max-retries=0
status=0
gcloud run jobs execute "$job" "${flags[@]}" --wait || status=$?
gcloud run jobs delete "$job" "${flags[@]}"
exit "$status"
