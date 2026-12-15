#!/usr/bin/env bash
# Isolated, offline plans. No state, credentials, backend files or user variables
# from an operator's configured Terraform directory are opened.
set -euo pipefail
cd "$(dirname "$0")/../.."
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
root="$work/infra/workbench"
mkdir -p "$root" "$work/bigquery"
cp infra/workbench/{attach,catalog,desktop,iam,main,monitoring,output,services,variables,versions}.tf infra/workbench/.terraform.lock.hcl "$root/"
cp -R infra/workbench/examples "$root/"
cp -R bigquery/workbench "$work/bigquery/"
# Exercise the precompiled registration path in an isolated plan. Examples
# intentionally use #0 until a publisher supplies actual object generations.
python3 - "$root/examples/registration.json" <<'PY'
import json, sys
from pathlib import Path
path = Path(sys.argv[1])
registration = json.loads(path.read_text())
registration["pipelines"][0].update(templateUri="gs://synthetic/test.yaml#1", templateSha256="1"*64)
for index, dataset in enumerate(registration["datasets"], start=1):
    assert dataset["inputManifest"].endswith("#0")
    dataset["inputManifest"] = dataset["inputManifest"][:-1] + str(2**53 + index)
path.write_text(json.dumps(registration))
PY
export TF_IN_AUTOMATION=1
# Force plan-only credentials so an accidental refresh cannot use an operator's ADC.
export GOOGLE_OAUTH_ACCESS_TOKEN=offline-test-no-access
unset GOOGLE_CREDENTIALS GOOGLE_APPLICATION_CREDENTIALS GOOGLE_CLOUD_KEYFILE_JSON GCLOUD_KEYFILE_JSON GOOGLE_IMPERSONATE_SERVICE_ACCOUNT TF_WORKSPACE TF_DATA_DIR TF_CLI_ARGS TF_CLI_ARGS_plan TF_CLI_ARGS_init
terraform -chdir="$root" fmt -check -recursive
initialize() {
  terraform -chdir="$root" init -backend=false -input=false -lockfile=readonly -no-color "$@"
}
# Reuse the locked local providers when present. A fresh checkout resolves the
# same hashes from the registry, with a single retry on a transient download.
if [[ -d "$PWD/infra/workbench/.terraform/providers" ]] && initialize -plugin-dir="$PWD/infra/workbench/.terraform/providers"; then
  echo "Verified local Terraform providers through the lock file."
else
  initialize || initialize
fi
terraform -chdir="$root" validate -no-color
for mode in attach provision; do
  terraform -chdir="$root" plan -input=false -refresh=false -no-color -var-file=examples/common.tfvars.example \
    -var-file="examples/$mode.tfvars.example" -var=verify_existing=false -out="$work/$mode.tfplan" > "$work/$mode.log"
  terraform -chdir="$root" show -json "$work/$mode.tfplan" > "$work/$mode.json"
done
# Use synthetic channel resource IDs only inside the disposable plan directory.
# The monitoring projects deliberately differ and the worker overrides its lag setting.
sed 's/coordination_project = "example-wb-central"/coordination_project = "example-wb-authority"/' \
  "$root/examples/common.tfvars.example" > "$root/monitored.tfvars"
cat >> "$root/monitored.tfvars" <<'EOF'

operational_alerts = {
  worker_channels    = ["projects/example-wb-central/notificationChannels/101"]
  firestore_channels = ["projects/example-wb-authority/notificationChannels/202"]
  firestore_errors_per_5m = 9
}
EOF
for mode in attach provision; do
  sed '/application = {/a\
  backlog_seconds = 420
' "$root/examples/$mode.tfvars.example" > "$root/$mode.tfvars"
  terraform -chdir="$root" plan -input=false -refresh=false -no-color -var-file=monitored.tfvars \
    -var-file="$mode.tfvars" -var=verify_existing=false -out="$work/monitored-$mode.tfplan" > "$work/monitored-$mode.log"
  terraform -chdir="$root" show -json "$work/monitored-$mode.tfplan" > "$work/monitored-$mode.json"
done
sed -e 's|example-wb-central/notificationChannels|example-wb-authority/notificationChannels|' \
  -e 's/firestore_errors_per_5m = 9/firestore_errors_per_5m = 0/' "$root/monitored.tfvars" > "$root/wrong.tfvars"
sed 's/backlog_seconds = 420/backlog_seconds = 29/' "$root/provision.tfvars" > "$root/wrong-worker.tfvars"
reject_alert_plan() {
  local first="$1" second="$2"
  shift 2
  if terraform -chdir="$root" plan -input=false -refresh=false -no-color -var-file="$first" \
      -var-file="$second" > "$work/wrong-alert.log" 2>&1; then
    echo "Expected monitoring input validation to fail" >&2
    exit 1
  fi
  for diagnostic in "$@"; do
    grep -q "$diagnostic" "$work/wrong-alert.log" || { cat "$work/wrong-alert.log" >&2; exit 1; }
  done
}
reject_alert_plan wrong.tfvars provision.tfvars 'notificationChannels/NUMBER' 'firestore_errors_per_5m must be a positive whole number'
reject_alert_plan monitored.tfvars wrong-worker.tfvars 'Set backlog_seconds to a whole number'
# Verify an invalid cross-environment bucket binding fails before any service call.
python3 - "$root/examples/common.tfvars.example" <<'PY'
import sys
from pathlib import Path
path = Path(sys.argv[1])
path.write_text(path.read_text().replace("example-wb-shared-qa-archive", "example-wb-shared-dev-archive"))
PY
if terraform -chdir="$root" plan -input=false -refresh=false -no-color -var-file=examples/common.tfvars.example \
    -var-file=examples/attach.tfvars.example -var=verify_existing=false > "$work/invalid.log" 2>&1; then
  echo "Expected cross-environment bucket validation to fail" >&2
  exit 1
fi
grep -q 'independent bucket IAM' "$work/invalid.log"
python3 -m unittest discover -s infra/workbench -p "test_*.py"
node --import tsx infra/workbench/plan-check.mjs "$work"
