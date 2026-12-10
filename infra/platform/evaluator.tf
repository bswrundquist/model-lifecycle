resource "google_service_account" "evaluator" {
  project      = local.project_id
  account_id   = "ml-model-evaluator"
  display_name = "Model Lifecycle held-out evaluator"
  depends_on   = [google_project_service.api]
}

locals {
  evaluator = "serviceAccount:${google_service_account.evaluator.email}"
}

resource "google_storage_bucket_iam_member" "evaluation_inputs" {
  for_each = toset(["hospitalization-30d", "hospitalization-60d", "hospitalization-90d"])
  bucket   = module.storage.buckets.data_bucket
  role     = "roles/storage.objectViewer"
  member   = local.evaluator
  condition {
    title = "${each.key}-evaluation"
    expression = join(" || ", [
      for directory in ["registrations", "datasets", "assignments", "split_data", "model_data"] :
      "resource.name.startsWith('${local.data_root}/${each.key}/${directory}/')"
    ])
  }
}

resource "google_storage_managed_folder_iam_member" "evaluation_bundles" {
  bucket         = google_storage_managed_folder.pipelines.bucket
  managed_folder = google_storage_managed_folder.pipelines.name
  role           = "roles/storage.objectViewer"
  member         = local.evaluator
}

resource "google_storage_managed_folder" "evaluations" {
  bucket          = module.storage.buckets.artifact_bucket
  name            = "evaluations/"
  deletion_policy = "PREVENT"
}

resource "google_storage_managed_folder_iam_member" "evaluation_receipts" {
  for_each       = toset(["roles/storage.objectCreator", "roles/storage.objectViewer"])
  bucket         = google_storage_managed_folder.evaluations.bucket
  managed_folder = google_storage_managed_folder.evaluations.name
  role           = each.key
  member         = local.evaluator
}

resource "google_project_iam_member" "evaluation_jobs" {
  project = local.project_id
  role    = "roles/bigquery.jobUser"
  member  = local.evaluator
}

resource "google_project_iam_custom_role" "evidence_writer" {
  project     = local.project_id
  role_id     = "mlEvaluationFactsWriter"
  title       = "Model Lifecycle evaluation facts writer"
  permissions = ["bigquery.tables.get", "bigquery.tables.getData", "bigquery.tables.updateData"]
}

resource "google_bigquery_dataset_iam_member" "evaluation_facts" {
  project    = local.project_id
  dataset_id = module.storage.bigquery_dataset_id
  role       = google_project_iam_custom_role.evidence_writer.name
  member     = local.evaluator
}

variable "evaluator_users" {
  description = "Principals that may score held-out data as the evaluator through the app, such as [\"user:you@example.com\"]. Empty grants nobody."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for member in var.evaluator_users : can(regex("^(user|group|serviceAccount):", member))])
    error_message = "Use user:, group: or serviceAccount: principals."
  }
}

resource "google_service_account_iam_member" "evaluator_users" {
  for_each           = toset(var.evaluator_users)
  service_account_id = google_service_account.evaluator.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = each.key
}
