#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
repo="${HEALTHPIPE_ROOT:-../vertex-ai-pipelines}"
pin="${HEALTHPIPE_COMMIT:-76f37e5fb6725a35c55026b2843d281ff7ea704d}"
test "$(git -C "$repo" rev-parse HEAD)" = "$pin" || { echo "Check out the selected immutable Healthpipe revision in a separate directory." >&2; exit 1; }
context=$(mktemp -d)
trap 'rm -rf "$context"' EXIT
# No sibling working tree, credentials or .git/config enter the build context.
git -C "$repo" bundle create "$context/source.bundle" HEAD
docker build --build-context "pipeline=$context" --build-arg "HEALTHPIPE_COMMIT=$pin" -t "${WB_IMAGE:-lifecycle-workbench:local}" "$@" .
