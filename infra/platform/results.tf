variable "training_ingestor_image" {
  description = "Digest-pinned image for the training results Cloud Run Job. Set in Dev after publishing the image."
  type        = string
  default     = null
  validation {
    condition     = var.training_ingestor_image == null ? true : can(regex("@sha256:[a-f0-9]{64}$", var.training_ingestor_image))
    error_message = "Use an image URI ending in @sha256:<64 hexadecimal digits>."
  }
}

locals {
  results     = terraform.workspace == "dev" ? toset(["training-results"]) : toset([])
  ingestion   = var.training_ingestor_image != null ? local.results : toset([])
  inbox       = "training-results/v1/"
  job_name    = "ingest-training-result"
  result_apis = toset(["pubsub.googleapis.com", "eventarc.googleapis.com", "workflows.googleapis.com", "workflowexecutions.googleapis.com", "run.googleapis.com"])
}

resource "google_project_service" "results" {
  for_each           = terraform.workspace == "dev" ? local.result_apis : toset([])
  project            = local.project_id
  service            = each.key
  disable_on_destroy = false
}

resource "google_artifact_registry_repository" "training_jobs" {
  for_each      = local.results
  project       = local.project_id
  location      = local.region
  repository_id = "training-jobs"
  format        = "DOCKER"
  depends_on    = [google_project_service.api]
}

resource "google_storage_bucket" "verified_training_results" {
  for_each                    = local.results
  project                     = local.project_id
  name                        = "${local.project_id}-training-results"
  location                    = upper(local.region)
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  versioning {
    enabled = true
  }
  lifecycle {
    prevent_destroy = true
  }
}

resource "google_pubsub_topic" "training_results" {
  for_each   = local.results
  project    = local.project_id
  name       = "model-lifecycle-training-results"
  depends_on = [google_project_service.results]
}

data "google_storage_project_service_account" "training_events" {
  for_each = local.ingestion
  project  = local.project_id
}

resource "google_pubsub_topic_iam_member" "training_events" {
  for_each = local.ingestion
  project  = local.project_id
  topic    = google_pubsub_topic.training_results[each.key].name
  role     = "roles/pubsub.publisher"
  member   = "serviceAccount:${data.google_storage_project_service_account.training_events[each.key].email_address}"
}

resource "google_storage_notification" "training_results" {
  for_each           = local.ingestion
  bucket             = google_storage_bucket.training_runs[0].name
  topic              = google_pubsub_topic.training_results[each.key].id
  payload_format     = "JSON_API_V1"
  event_types        = ["OBJECT_FINALIZE"]
  object_name_prefix = local.inbox
  depends_on         = [google_pubsub_topic_iam_member.training_events, google_eventarc_trigger.training_results]
}

resource "google_service_account" "training_ingestor" {
  for_each     = local.ingestion
  project      = local.project_id
  account_id   = "ml-training-ingestor"
  display_name = "Model Lifecycle training result ingestor"
}

resource "google_service_account" "training_dispatch" {
  for_each     = local.ingestion
  project      = local.project_id
  account_id   = "ml-training-dispatch"
  display_name = "Model Lifecycle training result dispatcher"
}

resource "google_project_iam_custom_role" "training_job_reader" {
  for_each    = local.ingestion
  project     = local.project_id
  role_id     = "mlTrainingJobReader"
  title       = "Model Lifecycle training job reader"
  permissions = ["aiplatform.pipelineJobs.get"]
}

resource "google_project_iam_member" "training_job_reader" {
  for_each = local.ingestion
  project  = local.project_id
  role     = google_project_iam_custom_role.training_job_reader[each.key].name
  member   = "serviceAccount:${google_service_account.training_ingestor[each.key].email}"
}

resource "google_storage_bucket_iam_member" "training_ingestor_read" {
  for_each = local.ingestion
  bucket   = google_storage_bucket.training_runs[0].name
  role     = "roles/storage.objectViewer"
  member   = "serviceAccount:${google_service_account.training_ingestor[each.key].email}"
}

resource "google_storage_bucket_iam_member" "training_validation_read" {
  for_each = local.ingestion
  bucket   = module.storage.buckets.data_bucket
  role     = "roles/storage.objectViewer"
  member   = "serviceAccount:${google_service_account.training_ingestor[each.key].email}"
  condition {
    title = "read-validation-inputs"
    expression = join(" || ", [
      for model in ["hospitalization-30d", "hospitalization-60d", "hospitalization-90d"] :
      join(" || ", [
        "resource.name.startsWith('${local.data_root}/${model}/model_input_manifests/')",
        "(resource.name.startsWith('${local.data_root}/${model}/model_inputs/') && resource.name.extract('/split={partition}/') == 'validation')",
      ])
    ])
  }
}

resource "google_storage_bucket_iam_member" "training_result_index" {
  for_each = var.training_ingestor_image == null || terraform.workspace != "dev" ? toset([]) : toset(["roles/storage.objectViewer", "roles/storage.objectCreator"])
  bucket   = google_storage_bucket.verified_training_results["training-results"].name
  role     = each.key
  member   = "serviceAccount:${google_service_account.training_ingestor["training-results"].email}"
}

resource "google_cloud_run_v2_job" "training_ingestor" {
  for_each            = local.ingestion
  project             = local.project_id
  location            = local.region
  name                = local.job_name
  deletion_protection = false
  template {
    template {
      service_account = google_service_account.training_ingestor[each.key].email
      max_retries     = 2
      timeout         = "600s"
      containers {
        name  = "ingestor"
        image = var.training_ingestor_image
        resources {
          limits = { cpu = "2", memory = "2Gi" }
        }
        env {
          name  = "ML_RESULTS_PROJECT"
          value = local.project_id
        }
        env {
          name  = "ML_RESULTS_BUCKET"
          value = google_storage_bucket.verified_training_results[each.key].name
        }
        env {
          name  = "ML_TRAINING_BUCKET"
          value = google_storage_bucket.training_runs[0].name
        }
      }
    }
  }
  depends_on = [google_project_service.results]
}

resource "google_cloud_run_v2_job_iam_member" "training_dispatch" {
  for_each = local.ingestion
  project  = local.project_id
  location = local.region
  name     = google_cloud_run_v2_job.training_ingestor[each.key].name
  role     = "roles/run.jobsExecutorWithOverrides"
  member   = "serviceAccount:${google_service_account.training_dispatch[each.key].email}"
}

resource "google_project_iam_custom_role" "training_operation_reader" {
  for_each    = local.ingestion
  project     = local.project_id
  role_id     = "mlTrainingOperationReader"
  title       = "Model Lifecycle Cloud Run operation reader"
  permissions = ["run.operations.get"]
}

resource "google_project_iam_member" "training_operation_reader" {
  for_each = local.ingestion
  project  = local.project_id
  role     = google_project_iam_custom_role.training_operation_reader[each.key].name
  member   = "serviceAccount:${google_service_account.training_dispatch[each.key].email}"
}

resource "google_workflows_workflow" "training_ingestion" {
  for_each        = local.ingestion
  project         = local.project_id
  region          = local.region
  name            = local.job_name
  service_account = google_service_account.training_dispatch[each.key].id
  source_contents = templatefile("${path.module}/training-ingestion.yaml", {
    job    = "projects/${local.project_id}/locations/${local.region}/jobs/${local.job_name}"
    bucket = google_storage_bucket.training_runs[0].name
  })
  depends_on = [google_project_service.results]
}

resource "google_project_iam_member" "training_workflow_invoker" {
  for_each = local.ingestion
  project  = local.project_id
  role     = "roles/workflows.invoker"
  member   = "serviceAccount:${google_service_account.training_dispatch[each.key].email}"
}

resource "google_eventarc_trigger" "training_results" {
  for_each        = local.ingestion
  project         = local.project_id
  location        = local.region
  name            = "training-results-finalized"
  service_account = google_service_account.training_dispatch[each.key].email
  matching_criteria {
    attribute = "type"
    value     = "google.cloud.pubsub.topic.v1.messagePublished"
  }
  transport {
    pubsub {
      topic = google_pubsub_topic.training_results[each.key].id
    }
  }
  destination {
    workflow = google_workflows_workflow.training_ingestion[each.key].id
  }
  depends_on = [
    google_project_iam_member.training_workflow_invoker,
    google_project_iam_member.training_operation_reader,
    google_cloud_run_v2_job_iam_member.training_dispatch,
  ]
}

output "training_result_index" {
  description = "Private bucket containing verified training results for the app."
  value       = try(google_storage_bucket.verified_training_results["training-results"].name, null)
}
