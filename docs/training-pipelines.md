# Dev training pipelines

Each hospitalization project can train the bound baseline. The 30-, 60- and 90-day projects have separate splits, assignments and defaults. New Dev jobs use `ml-challenger-runner@ml-lifecycle-dev.iam.gserviceaccount.com` in `us-central1`. The Dev data bucket holds the inputs, `ml-lifecycle-dev-pipeline-runs` holds training outputs, and the evaluator publishes evidence under `ml-lifecycle-dev-artifacts/evaluations/`.

## Add a model project to managed training

Use a stable model project ID for the workspace, the publisher, and the Vertex job label. Managed training accepts binary patient-day outcomes, ordered numeric features and a positive prediction horizon. The project policy must maximize ROC AUC on `scoring-v1`. Each published training, validation and held-out partition must contain both outcome classes. The operator check derives the centroid and probability scoring-specification hashes from the ordered features. This lets a qualified tree challenge a centroid champion on the same verified population. The project, dataset, assignment and scoring version identify the applicable pair, including on historical bindings.

1. Publish a dataset registration receipt and its `model-lifecycle-model-inputs/v1` manifest for the patient-and-time assignment. Keep the receipt and input manifest in the same format as the Dev examples, including generation and SHA-256 pins. Use `gs://<stage-data-bucket>/<project-id>/` as the dataset root. Custom feature extraction and outcome labels come from your data publisher. [Example registration](../public/datasets/dev/patient-observations-60d.json) · [Example model input](../public/datasets/dev/model-inputs-60d.json)
2. From the app folder, add the publication with one command. The example below uses `readmission-review` as the model project ID. Install the workspace dependencies with `npm ci` first so the command can run the app’s receipt validator.

   ```sh
   python3 infra/platform/bindings.py --onboard readmission-review \
     --registration path/to/registration.json \
     --model-inputs path/to/model-inputs.json
   ```

   The command copies the two files to `public/datasets/dev/projects/<project-id>/registration.json` and `model-inputs.json`, then checks and applies them. The check validates the local manifest contents, checksums, project, target, horizon, split references and class counts. If it fails, the copied files are removed and the registry is unchanged. Existing files with different content are never overwritten. Applying updates `infra/stage-bindings.json` and archives the previous revision. Running it again with the same files preserves the revision. The output lists the next steps. A full regeneration from Terraform also reads the staged project directories.

   To place the files yourself, use `--check-project <project-id>` and then `--apply-project <project-id>`.
3. Use the updated registry in the app server and the Dev result-ingestion image. Rebuild the app for preview or restart the dev server. If using Cloud Run result intake, rebuild and deploy its image before launching jobs. The image bundles its own copy of the registry. Adding a project keeps existing projects’ qualified templates and defaults available when their Dev resources and complete input records match the archived revision. A pending fit can retry with its original job ID and pinned inputs. If the runner, template, other resources or that project’s publication changes, register and qualify the template against the new route and select its default. Previously submitted jobs remain available for reconciliation. [Result intake deployment](training-result-intake.md#deploy-to-dev)
4. Create the workspace model with the same project ID, target and horizon. Register its receipt, select its published **Patient ID + time** holdout, and open **Train models**. The built-in nearest-centroid recipe uses the declared target and predictors. The current provisioned baseline labels its output “Hospitalization centroid candidate”, including jobs for another outcome. A team template can publish an outcome-specific name.
5. To train on another patient-and-time split, publish and stage the matching pair for that project and repeat the check and apply steps. Selecting another audited split in the workspace updates the comparison policy. The trainer reads the assignment pinned by the operator. When the old and new evaluation populations differ, evaluate the candidates on a common approved basis before replacing a champion.

### Create another synthetic hospitalization horizon

The bundled cohort generator can also publish a new horizon using the existing five predictors. For a seven-day outcome, pass `--horizon 7` before the `generate`, `ingest`, `split`, and `publish-inputs` subcommands. The default data root becomes `gs://<dev-data-bucket>/hospitalization-7d` and the target becomes `hospitalized_7d`. In the split policy set `prediction_horizon_days` to `7` and choose windows with enough separation for labels to mature. Save the `split` output as `registration.json` and the `publish-inputs --strategy patient_time` output as `model-inputs.json`, then apply the publication as described above. The three preloaded projects retain their existing dataset and split shortcuts. [Publisher commands and policy format](../data/README.md)

## Register and qualify a recipe

1. In **Data**, register the Dev publication for the intended horizon. The 60-day sample shows the input-manifest pin, features, target and partition objects. Fitting reads the training partition. [Sample inputs](../public/datasets/dev/model-inputs-60d.json)
2. Compile a KFP pipeline with an `inputs_manifest` object parameter. A parameterized trainer can also accept `training_parameters` with a numeric object default. Publish one task artifact named `challenger` under the routed output root. Include its SHA-256 in the artifact metadata. The report identifies the Vertex job and references the generation-pinned model bundle. The evaluator accepts data-only nearest-centroid, Random Forest, XGBoost and CatBoost representations with ordered numeric features. [Publisher](../vertex/publisher.py) · [Report schema](../public/challenger-report.schema.json) · [Scoring adapters](../data/recipe_scoring.py)
3. Publish the compiled YAML to a configured KFP repository. The server accepts the provisioned Dev repository and any additional exact repository roots listed in the server's comma-separated `ML_PIPELINE_REPOSITORIES`. Use the returned `/sha256:<digest>` URI. To publish the supplied Random Forest recipe, run the following command from the app directory.

   ```sh
   uv run vertex/tree_recipes.py random-forest /tmp/random-forest.yaml \
     --publish-to https://us-central1-kfp.pkg.dev/ml-lifecycle-dev/model-lifecycle
   ```

4. Open **Project Settings → Training pipelines → Register template**. Enter the URI, display name, version and owner. Select the projects, supported family, input and scorer contracts. **Register draft** records the immutable registration. **Validate template** resolves the compiled spec and checks the digest, runner read access, arguments and publisher. Qualification is the first billable step.
5. A platform operator runs the qualification command shown beside the draft, using the same `ML_WORKSPACE_DB` as the app. The local operating-system account controlling the server and its SQLite file is the pilot authorization boundary. Browser edits can register drafts and select project defaults. The operator CLI holds the permission to start billable qualification and enable a version.

   ```sh
   npm run pipeline -- list --project hospitalization-60d
   npm run pipeline -- qualify --project hospitalization-60d --version VERSION_ID --id ml-qual-example-60d-01
   ```

   Use lowercase letters, numbers and hyphens in the request ID. The CLI prints the Vertex resource. It waits for a verified report, reads the exact fitted bundle, checks the scorer and measures the pinned validation rows. Each intended project needs its own successful qualification. A failed job leaves its version in draft. Retry a lost acknowledgement with the same ID. Use a new ID to run a new fit after a terminal failure.

### Add a learning algorithm

A model project’s family groups related prediction outcomes. A training recipe’s family identifies the algorithm and the evaluator that can read its fitted artifact. Several immutable templates can use the same registered algorithm.

To support another algorithm, define its name in the TypeScript recipe family list and its version prefix, bundle validation, and scoring function in the Python scoring adapter. Export ordered numeric features and reproducible preprocessing, then compare the adapter’s predictions against the originating learner on a known fixture. The sampler currently varies tree count and depth for recipes declaring `trees`, `depth` and `seed`. Other parameter sets run their declared defaults. For comparisons across different scoring specifications, the evidence rules require approved equivalence and the same measured population. [Recipe registration](../src/domain/pipelines.ts) · [Bundle reader and scorer](../data/recipe_scoring.py) · [Prediction parity tests](../vertex/test_recipes.py) · [Comparison evidence](../src/domain/evidence.ts)

## Choose, compare and nominate

Open **Pipelines** to see available recipes. From the project overview, choose **Train models** to review a recipe against the registered split. A single compatible version appears as text. With several versions, select one or use the saved project default. **Train** applies that selection once. Use **Project Settings → Training pipelines → Save default** to change subsequent reviews. A retired or incompatible default prompts a new choice.

The 60-day pilot offers **Random Forest**, **CatBoost**, **XGBoost** and **Sampler**. Choose a tree recipe to train one challenger. Choose **Sampler** to compare configurations across qualified families. It starts with the registered defaults and samples additional tree counts and depths without replacement using seed 42. By default it previews two fits per family. Expand **Sampled configurations** to inspect the exact parameters, then use **Start Sampler in Dev** to submit the displayed budget. **Use built-in baseline** selects the nearest-centroid reference for a single run. [CatBoost qualification](https://console.cloud.google.com/vertex-ai/locations/us-central1/pipelines/runs/ml-qual-60d-catboost-41o1pm?project=ml-lifecycle-dev) · [XGBoost qualification](https://console.cloud.google.com/vertex-ai/locations/us-central1/pipelines/runs/ml-qual-60d-xgboost-41o1pm?project=ml-lifecycle-dev)

**Review all Dev pipelines** opens a budget for one fit per enabled template version on the same published split. Review the fit count, concurrency and time budget before starting. The server checks the version list again before accepting the experiment.

**Explore models** opens the recipe list and fit budget. The default is one configuration per selected family and one active fit at a time. A tuning pass can compare up to three declared configurations per parameterized tree family. The review shows the actual counts, concurrency and time limit. The coordinator stores the parent and child request IDs before submitting any jobs. Keep the workspace server running so the coordinator can enforce the time budget and reconcile cancellations. It resumes unfinished experiments after a restart. In **Experiments**, **Stop remaining fits** drops queued work immediately and requests cancellation for active jobs. Completed fits remain eligible for partial-result review.

Open **Experiments** for the validation leaderboard, patient and positive counts, parameters, output pins and child logs. Workers fit training data with the Dev runner. The coordinator evaluates the same pinned validation partition for each child. The experiment freezes its rankings at completion. Choose an eligible fit, record a reason for selecting a lower-ranked trial and acknowledge any partial result. **Nominate challenger** seals the choice and opens the existing held-out evaluation path. **Close without nomination** also seals the experiment. The nomination preserves the original fitted bytes.

A team with a completed external model can still use **Models → Import pipeline report**. Promotion uses the existing evidence and comparison policy. When a populated project changes its active Dev split, register the new publication and select its evaluation version deliberately. Cross-binding comparisons require the owner's approved relocation evidence. [Cutover and historical evidence](../infra/migration/README.md)

## 60-day Dev pilot, 7 December 2026

Model Lifecycle qualified its Random Forest v1.1 in `ml-lifecycle-dev`, then compared it with the bound baseline. The experiment allowed one fit per family, two concurrent jobs and 45 minutes. Both fits used the same registered training partition. Validation covered 75 observations from 56 patients with 14 positive observations. [Qualification job](https://console.cloud.google.com/vertex-ai/locations/us-central1/pipelines/runs/ml-qual-20261207-forest-60d-19xxvh-b?project=ml-lifecycle-dev)

| Recipe | Validation ROC AUC | Fit task duration | Vertex job |
| --- | ---: | ---: | --- |
| Hospitalization Random Forest v1.1 | 0.73419 | 4m 16s | [Random Forest fit](https://console.cloud.google.com/vertex-ai/locations/us-central1/pipelines/runs/ml-trial-94d4a4272276abe1b82af770a2ae96688b30655e?project=ml-lifecycle-dev) |
| Hospitalization baseline v1 | 0.54333 | 2m 54s | [Baseline fit](https://console.cloud.google.com/vertex-ai/locations/us-central1/pipelines/runs/ml-trial-987745e4d38185cc06a8e922d945a9dc423f8e77?project=ml-lifecycle-dev) |

The pilot nominated the top-ranked Random Forest in **Experiments**. Its original bundle scored **0.62214 held-out ROC AUC** on 81 observations from 62 patients with 25 positive observations. The project recorded its first champion at revision 1 in the isolated pilot workspace. **Copy Champion Info** includes the executable, parameters, child run, bundle pins and held-out evidence. [Pilot receipts and decision](training-pipeline-pilot.json)

The first qualification attempt stopped at Vertex's output-bucket permission check. The retry used a dedicated, versioned Dev pipeline-output bucket. The operator reconciled the qualification and both child job IDs, restarted the coordinator during the comparison, disabled team launches, restored the baseline default, and re-enabled the qualified forest. Retiring the first template preserved its failed receipt. After the held-out decision the operator removed the temporary evaluator impersonation grant.

On the pilot workstation, open the saved history with the following command, then select the 60-day **Experiments** view.

```sh
ML_WORKSPACE_DB="$HOME/.model-lifecycle/pilots/2026-12-07-pipeline-selection.sqlite" npm run dev
```

## Recovery and rollback

- **Lost acknowledgement.** Open **Overview → Train models → Recover submission** from any tab connected to this workspace. The server records the original request before submitting to Vertex. If the request did not reach the server, the original tab retains a copy. The frozen receipt includes the original executable, runner, root, policy, input and split. An exact-match conflict recovers the existing Vertex resource. A changed payload requires a new request. The previous console link is also displayed for submissions remembered by older browser versions.
- **Completed job with an unreadable report.** **Output needs attention** links to the job. Check the output name, project and run reference, generation, digest, training lineage and model format. Refresh after resolving a read-permission problem. Publish a new version for changed bytes.
- **Retire a version.** Run `npm run pipeline -- retire --version VERSION_ID`. The entry and its receipts remain available in history. Set an enabled replacement as the project default.
- **Suspend team launches.** Start the server with `ML_DISABLE_TEAM_PIPELINES=1`, then choose the bound baseline in Project Settings. In-flight work retains its recorded job IDs. Remove the setting and restart to restore qualified entries.
- **Operator access.** Use a workspace database owned by the platform operator. The server reads registered snapshots and validation inputs. Live held-out scoring uses application-default credentials authorized to impersonate the Dev evaluator. The evaluator reads pinned model bundles and publishes evaluation evidence. On macOS, XGBoost's native runtime requires OpenMP.
