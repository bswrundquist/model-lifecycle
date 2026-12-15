# Healthpipe worker protocol v1

Use the trusted checkout's locked Python 3.12 environment. `HEALTHPIPE_ROOT` selects the checkout. The default is the sibling `vertex-ai-pipelines`. Set `PYTHONDONTWRITEBYTECODE=1` on read-only mounts.

```sh
../vertex-ai-pipelines/.venv/bin/python workbench/runtime/worker.py COMMAND request.json
```

Pass `-` instead of a path for stdin. Each process handles one JSON request and writes one JSON response. Exit 0 includes `ok: true`. Exit 1 returns `ok: false`, `code` and a safe `error` summary. Keep stderr private. The local test harness alone enables synthetic diagnostics.

The coordinator owns identity, authorization, configuration resolution, approved locations, idempotency, quotas, deadlines and external job reconciliation. This executable is a private worker boundary. Never pass an arbitrary browser-provided receipt or executable location directly to it. The server supplies a short-lived evaluator credential through `WB_ACCESS_TOKEN`. Use `WB_QUOTA_PROJECT` or the request's `project` to configure the storage client. Never include secrets or signed URLs in JSON. For local work, use one canonical absolute workspace `root` and keep all source publications, configurations, templates and outputs within it.

## Commands

| Command | Caller supplies | Returned evidence |
| --- | --- | --- |
| `prepare` | `root`, `environment`, optional `publication` slug and `dataProject` | Deterministic synthetic registrations under `datasets.binary`, `multiclass`, `regression`, `temporal`. A named publication has disjoint people and encounters in the same environment. With a new publication, `horizonlessRegression: true` exercises a continuous target without a horizon. |
| `compile` | Compiler fields | Qualified KFP v2 template metadata, task and effective resource limits. |
| `source` | Registered publication, revision-checked by the API, with evaluator credentials | Reads the approved publication and ordered shard manifest only. Returns coverage, schema, row and group keys, assignment reference and shard pins without reading any row objects. |
| `preflight` | Compiler and study fields | `template`, `config`, `configUri`, `configSha256`, `archiveUri`, `dataset`, `basis`, `split`. Validates the actual approved destination and assignment. Managed source templates are published create-only at this step. No training configuration is published until staging. |
| `stage` | Frozen study with review pins | Review evidence plus `templateSpec` and `parameters` with exactly `config_uri` and `run_id`. Configuration is created once or verified. Persist its returned generation-qualified `configUri`. Submit separately using the coordinator. |
| `train` | Frozen study with review pins, local paths only | One native training run and its normalized receipt. Reuse of the exclusive run directory fails. |
| `ingest` | Frozen study, staged configuration pin and trainer evidence | Verified [receipt](schemas/healthpipe-receipt-v1.schema.json) from a completed archive. No fitting. |
| `evaluate` | New destination review pins and the original authoritative `receipt`. Include `evaluationRoot` to retain predictions in authorized storage | `runId`, `evaluatedRunId`, `evaluatedModelId`, `basis`, `metrics`, runtime and parity evidence, optional output artifact. Replays the fitted model against the new approved test observations. |
| `repair` | `root`, `receipt`, `artifactUri`, `model`, `environment`, `runId`, new `repairId` | Original executed notebook pin under `source` and a new versioned HTML `artifact`. |
| `bridge` | Explicitly approved three-role study plus `bridgeManifest` and `bridgeAssignmentUri` beside the original publication | Derived five-role assignment and publication pins. See the [publisher-side constraints](../../docs/runtime.md#optional-publisher-side-bridge). |

## Compiler fields

Use the full Git `commit`, registered module folder `entryPoint`, and integer `resources.cpu` and `resources.memory` in GiB. The compiler reads the actual preset. Managed execution requires `trainImage` and `renderImage` with registry SHA-256 digests. Register an existing graph by supplying both `templateUri` and `templateSha256`. Only local execution can use development image names. Local notebook mode uses the checked-out source and dependency lock.

## Study fields

Use `root`, `runId`, `operationId`, `attempt`, `model`, `environment`, `job`, `project`, `region`, `task`, `target`, `budget`, `artifactUri`, `inputManifest` and `manifestSha256`. The last two identify the [approved publication](schemas/publication-v1.schema.json). Managed studies require an exact destination `configUri`. Local studies default to `root/configs/environment/model/runId.json`. Archive output is `artifactUri/model/environment/runs/runId`. Use generation-qualified GCS input references and plain destination URIs.

Optional `featureSet` resolves to an ordered approved subset. The synthetic publisher provides `all`, `partial` (marker) and `weak` (age). A caller that supplies exact `features` and a named set must provide matching values. Budget maps to native `search.budget` with the producer's cross-field constraints. The reference advanced configurations require at least three trials.

After review, send back the returned `template.uri` as `templateUri`, `template.sha256` as `templateSha256` and `configSha256`. Keep the logical run and operation identity unchanged. The managed `trainer` record must include the verified `job`, `runId`, `archiveUri` and `state` equal to `SUCCEEDED`. The coordinator checks the trainer task's start, finish, request fingerprint and `executed_notebook.metadata.canonical_run`. Supply `renderer` separately. Canonical card readiness is recorded under `completion.canonicalCard`.

Inspect [the adapter guide](../../docs/runtime.md) for examples, limits, split semantics, recovery and verification commands.
