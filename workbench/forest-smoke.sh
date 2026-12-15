#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
healthpipe_root="$(cd "${HEALTHPIPE_ROOT:-../vertex-ai-pipelines}" && pwd -P)"
MODEL_LIFECYCLE_HEALTHPIPE_SMOKE=1 PYTHONPATH="$healthpipe_root/src" \
  HEALTHPIPE_GIT_COMMIT="$(git -C "$healthpipe_root" hash-object src/healthpipe/forest.py)" \
  uv run --no-project --python 3.12 \
    --with-requirements "$healthpipe_root/tools/docker/managed-forest.lock" \
    --with jsonschema==4.25.1 --with pytest==9.0.2 \
    python -m pytest -q -o pythonpath=data \
    vertex/test_healthpipe_recipe.py vertex/test_recipes.py -k 'healthpipe or managed or pinned_shard'
