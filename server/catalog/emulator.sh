#!/usr/bin/env bash
# Firebase's local Firestore emulator, pinned to the upstream release digest.
set -euo pipefail
cd "$(dirname "$0")/../.."
work="$(mktemp -d)"
jar="${FIRESTORE_JAR:-$work/firestore.jar}"
if [[ ! -f "$jar" ]]; then
  curl --fail --location --silent --show-error --retry 2 --max-time 180 \
    https://storage.googleapis.com/firebase-preview-drop/emulator/cloud-firestore-emulator-v1.22.0.jar --output "$jar"
fi
python3 - "$jar" <<'PY'
import hashlib,sys
with open(sys.argv[1], 'rb') as file:
    if hashlib.sha256(file.read()).hexdigest() != '9b6498b7f62714d67f48f59b3818883cd682dbcd46b9f59511de81c97bb5166c':
        sys.exit('Unexpected emulator digest')
PY
pid=""
cleanup() {
  if [[ -n "$pid" ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT
# The JVM starts two auxiliary listeners. Select all three ports explicitly
# and retry a startup bind race without touching any existing process.
for attempt in 1 2 3; do
  read -r port channel websocket < <(python3 - <<'PY'
import socket
sockets = [socket.socket() for _ in range(3)]
for listener in sockets:
    listener.bind(("127.0.0.1", 0))
print(*(listener.getsockname()[1] for listener in sockets))
PY
  )
  export FIRESTORE_EMULATOR_HOST="127.0.0.1:$port"
  java -jar "$jar" --host 127.0.0.1 --port "$port" --webchannel_port "$channel" \
    --websocket_port "$websocket" --project_id demo-lifecycle > "$work/emulator.log" 2>&1 &
  pid=$!
  for _ in {1..100}; do
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid" 2>/dev/null || true
      pid=""
      break
    fi
    if grep -q "API endpoint" "$work/emulator.log" && curl --silent --max-time 1 "http://$FIRESTORE_EMULATOR_HOST" >/dev/null; then
      node --import tsx --test server/catalog/catalog.test.ts
      exit $?
    fi
    sleep 0.2
  done
  if [[ -n "$pid" ]] || ! grep -q 'Address already in use' "$work/emulator.log"; then break; fi
done
cat "$work/emulator.log" >&2
exit 1
