resource "google_bigquery_dataset" "stage" {
  project       = local.target.project_id
  location      = local.target.region
  dataset_id    = local.target.dataset_id
  friendly_name = "Model Lifecycle (${upper(var.environment)})"
  description   = "Model Lifecycle release data for ${var.environment}."
  labels        = { environment = var.environment }

  lifecycle {
    prevent_destroy = true
  }
}

output "bigquery_dataset_id" {
  description = "BigQuery dataset ID for this environment."
  value       = google_bigquery_dataset.stage.dataset_id
}
