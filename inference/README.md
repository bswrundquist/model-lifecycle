# 60-day Dev batch inference

[Open Batch inference in the local app](http://127.0.0.1:5173/#/hospitalization-60d/verification/reference). The recorded job belongs to the earlier Dev project, `ml-lifecycle-shared`. **Check previous execution** reads its latest Cloud Run execution and worker receipt. **Replay this snapshot** starts a billable execution when the reference deployment matches the active Dev binding. The app currently uses `ml-lifecycle-dev` for new training runs.

For operators maintaining the earlier project, this command starts its billable job directly.

```sh
gcloud run jobs execute ml-dev-inference-60d --project=ml-lifecycle-shared --region=us-central1 --wait
```

The [release](release.json) records the container digest, model bundle, point-in-time feature snapshot, known prediction and BigQuery destination. The snapshot contains the last observation date of the registered synthetic 60-day dataset. Its provenance includes the original Parquet partition and dataset manifest. The worker only receives predictors, patient-day keys and the feature cutoff. The score is a signed nearest-centroid distance difference.

The worker loads the generation-pinned model and preprocessing, checks the known prediction, scores each patient-day and uses an atomic BigQuery `WRITE_EMPTY` load into a dedicated table for this image, bundle and snapshot. It reads every persisted key, score and version back before publishing a receipt under `receiptRoot/<execution>.json`. A replay recomputes the scores and checks the existing rows. A partial table, duplicate key or different score fails verification. Each row records the execution that originally wrote it. The read-back checksum excludes the name of the replaying execution so independent receipts can be compared.

## Rebuild this Dev deployment

Run these commands at the repository root with the active Dev binding, authenticated Docker access to the Dev Artifact Registry repository, Google Cloud CLI credentials and application-default credentials. The existing job uses the dedicated `ml-dev-inference` identity. It has project-level BigQuery job submission, scoped reads of the published reference bundle and inference inputs, permission to create receipts under the inference receipt prefix, and editor access to its individual output table.

```sh
dev_image=us-central1-docker.pkg.dev/ml-lifecycle-shared/dev/ml-dev-inference
build_info=$(mktemp)
replay_record=$(mktemp)
job_env=$(mktemp)

docker buildx build --platform linux/amd64 --provenance=false --push \
  --file inference/Dockerfile --tag "$dev_image:dev-60d" --metadata-file "$build_info" .
uv run vertex/verify_roundtrip.py infra/migration/measurement-60d.json > "$replay_record"
uv run inference/prepare.py --replay "$replay_record" \
  --image "$dev_image@$(jq -r '."containerimage.digest"' "$build_info")"

bq add-iam-policy-binding \
  --member=serviceAccount:ml-dev-inference@ml-lifecycle-shared.iam.gserviceaccount.com \
  --role=roles/bigquery.dataEditor "$(jq -r '.table | sub("\\.";":")' inference/release.json)"
jq '{RELEASE_JSON: tojson}' inference/release.json > "$job_env"
gcloud run jobs deploy ml-dev-inference-60d --project=ml-lifecycle-shared --region=us-central1 \
  --image="$(jq -r .image inference/release.json)" \
  --service-account=ml-dev-inference@ml-lifecycle-shared.iam.gserviceaccount.com \
  --env-vars-file="$job_env" --tasks=1 --parallelism=1 --cpu=1 --memory=512Mi \
  --task-timeout=5m --max-retries=1
```

The pilot runs on demand. QA and Prod use the separate approved handoff workflow.
