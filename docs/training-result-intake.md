# Ingest completed Vertex training results

1. Fit the model and export the model, preprocessing, runtime details and schemas to the configured Dev pipeline bucket.
2. Pin those artifacts in the model manifest. The publisher then writes `gs://ml-lifecycle-dev-pipeline-runs/training-results/v1/<vertex-run-id>/results.json`. The file contains the challenger report and the training row and positive-label counts. The Vertex challenger artifact records the result file's SHA-256. [Example results.json](../public/contracts/training-result-v1.example.json) · [JSON Schema](../public/contracts/training-result-v1.schema.json) · [Referenced challenger schema](../public/challenger-report.schema.json)
3. Cloud Storage publishes an `OBJECT_FINALIZE` event to `model-lifecycle-training-results`. The event identifies the bucket, object name and generation. Eventarc delivers it to a workflow that starts the Cloud Run Job with those three fields. [Cloud Storage notification attributes](https://docs.cloud.google.com/storage/docs/pubsub-notifications) · [Eventarc to Workflows](https://docs.cloud.google.com/workflows/docs/trigger-workflow-eventarc)
4. The job reads that exact generation, checks it against a successful Vertex job from the configured runner, and checks the artifact bundle and input pins. It independently computes validation ROC AUC and creates `gs://ml-lifecycle-dev-training-results/verified-training-results/v1/<vertex-run-id>.json`. Repeated delivery of the same generation returns the existing receipt. Trial and qualification results keep their existing review workflow.
5. **Training & runs** refreshes the pipeline feed and displays the ingested validation score and training counts. The app can register the verified challenger from that feed. Held-out evaluation still governs champion selection. Older templates without a results digest continue through their existing report verification path.

## Deploy to Dev

Use the existing `infra/platform` Dev workspace. The first Terraform apply creates the Docker repository and receipt bucket. Build and publish the ingestion image, then set `training_ingestor_image` to its digest URI in the Dev Terraform inputs and apply the reviewed plan. This second apply creates the job, dispatcher and notification.

```sh
gcloud auth configure-docker us-central1-docker.pkg.dev
image=us-central1-docker.pkg.dev/ml-lifecycle-dev/training-jobs/ingestor
docker buildx build --platform linux/amd64 --provenance=false --push \
  -f training_results/Dockerfile -t "$image:v1" .
gcloud artifacts docker images describe "$image:v1" \
  --format='value(image_summary.fully_qualified_digest)'
```

Grant the workspace server's existing Google identity `roles/storage.objectViewer` on `ml-lifecycle-dev-training-results`. Publish and qualify a fresh version of each updated Vertex template, then select it for training. Deploy the job before enabling the updated template. The job image includes the binding registry, so rebuild it when the approved Dev input pins change.

For a smoke run, submit Dev training and confirm the result object, successful workflow and Cloud Run execution, verified receipt, and validation result in **Training & runs**. A pending receipt appears as **Awaiting GCS ingestion**.

## Replay a delivery

Inspect the failed Workflow execution and Cloud Run task logs. After correcting a failure, rerun the ingestor for the original bucket, object and generation. The generation is available in the workflow execution's event argument.

```sh
gcloud run jobs execute ingest-training-result --project=ml-lifecycle-dev \
  --region=us-central1 --wait \
  --update-env-vars="ML_EVENT_BUCKET=ml-lifecycle-dev-pipeline-runs,ML_EVENT_OBJECT=training-results/v1/$RUN_ID/results.json,ML_EVENT_GENERATION=$GENERATION"
```
