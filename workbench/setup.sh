#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
repo="${HEALTHPIPE_ROOT:-../vertex-ai-pipelines}"
pin="${HEALTHPIPE_COMMIT:-76f37e5fb6725a35c55026b2843d281ff7ea704d}"
if [ ! -e "$repo" ]; then
  git clone --no-checkout https://github.com/bswrundquist/vertex-ai-pipelines "$repo"
  git -C "$repo" checkout --detach "$pin"
fi
test "$(git -C "$repo" rev-parse HEAD)" = "$pin" || {
  echo "Keep your existing checkout. Set HEALTHPIPE_ROOT to a fresh path to install revision $pin." >&2
  exit 1
}
(cd "$repo" && uv sync --locked --python 3.12 --inexact)
if [ ! -x workbench/.venv/bin/python ]; then uv venv --python 3.12 workbench/.venv; fi
uv pip install --python workbench/.venv/bin/python -r workbench/legacy-requirements.txt
npm run build
