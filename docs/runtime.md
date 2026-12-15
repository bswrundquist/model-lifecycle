# Healthpipe integration and verification

The adapter runs the [pinned reference checkout](https://github.com/bswrundquist/vertex-ai-pipelines/tree/76f37e5fb6725a35c55026b2843d281ff7ea704d) through its native configuration, KFP compiler, notebook trainer, archive verifier and prediction runtime. All integration code lives in this app. The upstream checkout needs no modifications.

## Set up the runtime

Use a clean, operator-reviewed checkout. The quick start assumes a sibling directory and the matching Python 3.12 environment. To keep an existing checkout intact, select another trusted checkout with `HEALTHPIPE_ROOT`.

```sh
export HEALTHPIPE_ROOT="$(cd ../vertex-ai-pipelines && pwd -P)"
git -C "$HEALTHPIPE_ROOT" rev-parse HEAD
(cd "$HEALTHPIPE_ROOT" && uv sync --locked --python 3.12)
PY="$HEALTHPIPE_ROOT/.venv/bin/python"
"$PY" -m pytest -q workbench/runtime/test_runtime.py
"$PY" workbench/runtime/publish_schemas.py --check
```

Only register reviewed, immutable source revisions and images. The app's Git discovery reads tree names. An independently configured worker checkout supplies the compiler, default study configuration, notebook and scoring code. The worker checks Git status, commit, Python and locked dependency versions. The compiler runs in a separate process with a temporary home and an explicit environment without the evaluator token. A child process alone cannot safely run untrusted code. Protect the checkout, worker identity and environment storage with deployment controls. Use separate IAM boundaries for each environment. The local OS account is a development boundary only.

For another team's compatible repository, set `WB_RUNTIMES` on the API and coordinator to a JSON object mapping the exact repository URL, an `@` and full commit to an absolute, reviewed checkout. Each entry has its own locked `.venv`. Enable the Git host and, for authenticated discovery, configure a repository-bound secret reference. The entry point is the Python module folder under `pipelines/`. A compatible repository needs the Healthpipe v1 data and bundle contracts, a matching `components/train/config.yaml` and `model_card.ipynb` under that folder, and the same `python -m pipelines.<entry>.pipeline` compiler arguments and output mapping. An arbitrary Git tree is insufficient to qualify a launch.

## Register and qualify an executable

Register either the reviewed source commit with digest-qualified trainer and renderer image references, or those pins plus an immutable `gs://bucket/graph.yaml#generation` and its SHA-256. Precompiled graphs are checked against the trusted compiler's complete IR, including container commands and arguments. Source compilation uses the requested CPU and GiB limits before KFP builds the graph. Managed preflight writes only the reusable, digest-addressed template under the destination configuration directory. Accepted staging creates the configuration with a [generation-match precondition](https://cloud.google.com/storage/docs/request-preconditions). A retry verifies existing bytes. The launch object uses exactly `config_uri` with a pinned generation and `run_id`.

| Setting | Enforcement |
| --- | --- |
| Trial budget | `search.budget` in the native study. The reference advanced presets need a trial for each of three enabled families. |
| Trainer CPU and memory | Checked on the actual KFP executor. The second executor requests one CPU and 2 GiB. Local notebook execution records these compiled settings without enforcing Vertex resource limits. |
| Caching | Both compiled tasks must disable [execution caching](https://cloud.google.com/vertex-ai/docs/pipelines/configure-caching). Ingestion also requires ordered successful training and selection steps and a fresh archive. |
| Timeout, cancellation, scheduling, retries | Enforced by the coordinator and local job supervisor outside the native study. |

The pipeline's Optuna search, preprocessing, calibration and policy selection remain inside the native notebook. The selected trial can be its untuned linear reference. The receipt lists the dummy, untuned fit and search attempts separately. The trial preview contains at most 100 records including the winner. The complete record is pinned in `trials.json`.

## Publish an approved destination contract

The data owner supplies an approved [publication](../workbench/runtime/schemas/publication-v1.schema.json), [ordered shard manifest](../workbench/runtime/evidence/shards-example.json), and assignment Parquet. See the [synthetic example](../workbench/runtime/evidence/publication-example.json) and [upstream data contract](https://github.com/bswrundquist/vertex-ai-pipelines/blob/76f37e5fb6725a35c55026b2843d281ff7ea704d/docs/data.md). Local paths are absolute and canonical. Managed references carry a positive decimal generation after `#`. Pin every shard with its SHA-256 as well. Preserve byte order. The fingerprint hashes the concatenated binary SHA-256 digests of the ordered files. Source and assignment objects stay in the approved publication bucket by default. The producer owns patient-key semantics, label construction, feature availability and sensitivity assertions. A manifest is evidence of the declaration, never independent proof of scrubbing.

The envelope identifies the environment, owner, project, population, label definition, optional horizon, normalized pandas column types, row count, time window where applicable, task and feature allowlist. `featureSets` can name approved ordered subsets. Use a single label type and preserve class order. Encode classes with integer values outside the JavaScript safe range as strings in both the table and publication. The adapter validates required columns and types, row uniqueness, label support and the configured clinical time rules before fitting. Unknown native settings are rejected by the producer's [configuration schema](../workbench/runtime/schemas/healthpipe-config-v1.schema.json) and cross-field validation. All roles must retain their exact source positions, row keys and fingerprint.

| Role | Meaning |
| --- | --- |
| train | Fit candidate estimators and fitted preprocessing. |
| tune | Select the winning candidate. |
| calibration | Fit optional probability calibration or patient-block interval radius. Reserved when unused. |
| threshold | Select a binary rule, inspect multiclass one-vs-rest cutpoints or review confidence and coverage. Reserved for regression. |
| test | Evaluate the frozen model once for this study. |

Group and strict patient-time assignments require patient separation. Temporal approvals require feature, index and label timestamps and an as-of date. The native verifier recomputes cutoffs, purging, embargo and exclusion reasons. A chronological-only strategy permits returning patients, with disjoint observation keys and compatible maturity cutoffs during incumbent re-evaluation.

### Optional publisher-side bridge

A three-role publication can be converted only when the upstream owner already supplies the **same ordered table** and a group-disjoint assignment with `training`, `validation` and `held_out_evaluation` in its `split` column. The input publication declares `roles: legacy-three` and contains the same role-file columns required by the five-role format, including ordered `row_position`, `source_fingerprint`, identity keys and empty `exclusion_reason`. This operation cannot recover a common source table by concatenating the legacy app's partition files.

Run the explicit `bridge` command as the authorized publisher. Its request has the normal preflight fields plus fresh `bridgeManifest` and `bridgeAssignmentUri` paths beside the source publication. The resulting publication retains all original evidence. Training maps to train and final evaluation maps to test unchanged. Sort validation patients by SHA-256 of the canonical JSON array containing the bridge version and patient key. Assign successive patients round-robin to tune, calibration and threshold. The conversion uses no outcomes. Verify patient isolation, support and cohort rules before writing. Each later preflight replays the conversion against its source. Incompatible data, shared patients, missing contracts, time-based splits or insufficient validation support require a new upstream publication.

## Ingestion, comparisons and recovery

The expected archive is `artifactUri/model/environment/runs/runId`. The worker requires a successful trainer execution and its `executed_notebook.metadata.canonical_run` from the submitted Vertex job. The independent renderer's final HTML artifact supplies no authoritative archive identity. A successful training archive retains its canonical card when a separate renderer fails. The coordinator retains the managed job's actual status.

The [normalized receipt](../workbench/runtime/schemas/healthpipe-receipt-v1.schema.json) records machine-readable metrics and identity plus immutable artifacts. See a [real synthetic receipt](../workbench/runtime/evidence/receipt-example.json). Local object generations are SHA-256 strings. GCS generations are decimal strings, with [generation-constrained downloads](https://cloud.google.com/python/docs/reference/storage/latest/google.cloud.storage.blob.Blob) and verified sizes and digests. Limits are 500 archive payloads, 512 MiB each, 8 GiB total and 25 MiB for the card viewer. Local input loading and evaluation also require enough memory for the approved cohort. A missing or inaccessible archive object blocks initial verification. Restore the pinned object or access, then reconcile the same job. A terminal failed fit needs a new attempt ID. The renderer-only repair reads the verified executed notebook and publishes a new `repairs/<repairId>/model_card.html`. It never reserves or trains the original run again.

The scoring worker alone loads fitted bundles. [Joblib loading can execute code](https://scikit-learn.org/stable/model_persistence.html), so preserve write isolation for registered trusted producers. Historical replay materializes the exact manifest, predictor, estimator, dependency requirements and fixture generations before loading through the installed predictor. The adapter verifies task, feature and class mappings, estimator checksum, predictor code and runtime versions. It replays the synthetic fixture and compares held-out predictions and metrics to the producer. Numeric parity checks allow tiny cross-architecture floating-point differences. Eligibility uses the reported unrounded metrics.

The evaluation identity hashes the ordered test identities, timestamps and exact labels and records semantics, observations, exclusions, weight convention, class order, operating-rule interpretation and metric implementation hashes. Different feature subsets can score the same observations. A new basis requires scoring the frozen target-environment model without fitting it. The worker rejects overlapping development patients for grouped comparisons. Row-level re-evaluation output remains under the destination evaluation root.

Binary `average_precision` uses scikit-learn's average precision and `roc_auc` uses positive-class probabilities. Binary operating metrics use the inclusive frozen threshold. Multiclass `f1_macro` averages class-specific F1 in declared order with undefined class values omitted. Regression `rmse` is the square root of mean squared error in target units. The pipeline's untuned linear and dummy metrics are internal references. Its uncertainty intervals provide no significance test for a different champion. [Upstream evaluation definitions](https://github.com/bswrundquist/vertex-ai-pipelines/blob/76f37e5fb6725a35c55026b2843d281ff7ea704d/docs/evaluation.md).

## Verify a metric report and review an alternative rule

`POST /api/wb/check-metrics` accepts a registered `runId` and optionally one of `previewCutoff` or `previewRule`. The API verifies access and identifies the evaluator from the recorded binding. The worker restores the exact versions of the prediction and split Parquet files, resolved configuration, model manifest, metrics, uncertainty and, for classifiers, policies. It verifies row alignment and recomputes the producer's candidate and baseline scores. This inspection never fits an estimator. [Verifier](../workbench/runtime/operating_evidence.py) · [Independent metric calculations](../workbench/runtime/metric_audit.py).

The [example export](workbench/evidence/ready-metric-check.json) uses two units per false positive and nine per miss. It contains aggregate values and seven generation-pinned object references. Use [the JSON schema](../public/contracts/workbench/metric-check-v1.schema.json) to validate the envelope.

| Field under `value` | Interpretation |
| --- | --- |
| `modelVersion`, `configuration`, `basisId`, `splitId` | Frozen identity of the selected model, request resolution and evaluation evidence |
| `finalMetrics.test`, `.baseline`, `.dummy` | Three original test series. A preview cannot substitute a different decision policy into these scores. |
| `selectionSplit`, `selectionRows`, `selectionPatients` | The separate development sample used for the options |
| `options` | Each rule's cutoff and development metrics or an explicit null result. `selected` marks the producing model's fitted operating rule. The candidate preview has the separate name `preview`. |
| `development.rules`, `development.classOrder`, `development.positiveClass` | Exact parameters for each option and the producer's label interpretation |
| `development.pricing.perRow` | Comparable cost per row using the same two weights across the binary options. The formula is `(fp × fp_cost + fn × fn_cost) / selectionRows`. A rule's native `metrics.expected_cost` can use different original weights. |
| `checks.boundsReplayed` | Whether the verifier also reproduced the reported candidate interval bounds. A false value leaves point estimates checked. |

Only a new reviewed training request can use a preview. Fixed cutoffs map to `thresholds.fixed` with `deployment=fixed`. Other binary rules pass their objective and specific controls into `thresholds`. For example, `recall_at_max_alert_rate` carries the fraction `max_alert_rate`. Multiclass accepts `min_confidence`. Preflight checks native constraints and the declared task. The trainer chooses automatic cutoffs again on the new run's threshold split. For the corresponding decisions and workload tradeoffs see [the managed review](workbench/readiness.md#what-the-scores-mean).

## Exercise the adapter independently

```sh
"$PY" workbench/runtime/acceptance.py --all --report /tmp/healthpipe-acceptance.json
"$PY" workbench/runtime/acceptance.py --variation --report /tmp/healthpipe-variation.json
(cd "$HEALTHPIPE_ROOT" && uv sync --locked --python 3.12 --group local-demo)
"$PY" workbench/runtime/docker_acceptance.py --report /tmp/healthpipe-docker.json
```

The first command creates a fresh temporary workspace and prints the location. Its run JSON files pin the actual model cards under `archives/<model>/dev/runs/<runId>/model_card.html`. The [seven-graph evidence](../workbench/runtime/evidence/acceptance.json) includes ten real fits with predesigned feature subsets and deterministic ties. The [resource and evaluation evidence](../workbench/runtime/evidence/variation.json) exercises a different compiled profile, regression without a horizon and a frozen incumbent on a distinct same-environment cohort. The [Docker evidence](../workbench/runtime/evidence/docker.json) uses upstream images, the [local KFP runner](https://www.kubeflow.org/docs/components/pipelines/user-guides/core-functions/execute-kfp-pipelines-locally/) and a temporary versioned GCS emulator. It checks the independent renderer, idempotent staging, historical manifest and card reads after replacing the latest versions, and a renderer-only repair. These exercises leave live IAM, quotas, BigQuery and Vertex behavior unverified.

### Explicit synthetic cloud publisher

With operator ADC and a private test bucket, use the following command separately for each isolated environment. It generates only synthetic data. Every output is create-only. Reuse the identical location to verify a delivery or provide a new test prefix for a changed release. The command prints the dataset registration fields. The application supplies the intended model, record ID and revision.

```sh
"$PY" workbench/runtime/publish_synthetic.py \
  --environment "$ENVIRONMENT" --data-project "$DATA_PROJECT" \
  --destination "gs://$SYNTHETIC_TEST_BUCKET/$TEST_PREFIX" > /tmp/synthetic-publication.json
```

Use this publisher only for synthetic integration checks. The production data-publishing team supplies its own approved manifests. Consult the [worker protocol](../workbench/runtime/contract.md) for request fields and caller responsibilities.
