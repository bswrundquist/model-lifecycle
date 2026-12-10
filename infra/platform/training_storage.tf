# Vertex validates get/create on the output bucket before starting a pipeline.
# Isolate executable outputs from the evaluator's immutable receipts.
resource "google_storage_bucket" "training_runs" {
  count                       = terraform.workspace == "dev" ? 1 : 0
  name                        = "${local.project_id}-pipeline-runs"
  project                     = local.project_id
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
resource "google_storage_bucket_iam_member" "training_outputs" {
  for_each = terraform.workspace == "dev" ? toset(["roles/storage.objectUser", "roles/storage.bucketViewer"]) : toset([])
  bucket   = google_storage_bucket.training_runs[0].name
  role     = each.value
  member   = local.runner
}
resource "google_storage_bucket_iam_member" "fitted_models" {
  count  = terraform.workspace == "dev" ? 1 : 0
  bucket = google_storage_bucket.training_runs[0].name
  role   = "roles/storage.objectViewer"
  member = local.evaluator
}
