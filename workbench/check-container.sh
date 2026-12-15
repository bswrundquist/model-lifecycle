#!/bin/sh
set -eu
image="${WB_IMAGE:-lifecycle-workbench:local}"
# A packaged service may never bootstrap a local administrator or SQLite.
reject() {
  expected="$1"
  shift
  if result=$(docker run --rm "$@" 2>&1); then
    echo "Unexpected startup success" >&2
    exit 1
  fi
  printf '%s' "$result" | grep -Fq "$expected" || { echo "$result" >&2; exit 1; }
}
reject 'WB_STORE must configure Firestore and BigQuery' "$image"
reject 'Local development cannot run in production' -e WB_MODE=local "$image" npm run wb:worker
reject 'Local development cannot run in production' "$image" npm run wb:sandbox
reject 'Cloud mode requires real GCP services' -e FIRESTORE_EMULATOR_HOST=localhost:8080 "$image"
echo 'Cloud image rejected missing configuration, local identities and emulators.'
