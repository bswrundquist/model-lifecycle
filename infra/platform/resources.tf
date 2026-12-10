module "storage" {
  source      = "../modules/environment_storage"
  environment = terraform.workspace
  target = {
    project_id      = local.project_id
    region          = local.region
    dataset_id      = "model_lifecycle"
    data_bucket     = "${local.project_id}-data"
    artifact_bucket = "${local.project_id}-artifacts"
  }
  depends_on = [google_project_service.api]
}

resource "google_artifact_registry_repository" "templates" {
  project       = local.project_id
  location      = local.region
  repository_id = "model-lifecycle"
  format        = "KFP"
  description   = "Versioned Model Lifecycle pipeline templates"
  labels        = { environment = terraform.workspace }
  depends_on    = [google_project_service.api]
  lifecycle {
    prevent_destroy = true
  }
}

resource "google_service_account" "runner" {
  project      = local.project_id
  account_id   = "ml-challenger-runner"
  display_name = "Model Lifecycle ${upper(terraform.workspace)} pipeline runner"
  depends_on   = [google_project_service.api]
}

resource "google_project_service_identity" "vertex" {
  provider   = google-beta
  project    = local.project_id
  service    = "aiplatform.googleapis.com"
  depends_on = [google_project_service.api]
}

resource "google_project_iam_member" "vertex_service_agent" {
  project = local.project_id
  role    = "roles/aiplatform.serviceAgent"
  member  = "serviceAccount:${google_project_service_identity.vertex.email}"
}

resource "google_vertex_ai_metadata_store" "default" {
  provider        = google-beta
  project         = local.project_id
  region          = local.region
  name            = "default"
  description     = "Model Lifecycle pipeline metadata"
  deletion_policy = "PREVENT"
  depends_on      = [google_project_iam_member.vertex_service_agent]
}

locals {
  runner    = "serviceAccount:${google_service_account.runner.email}"
  data_root = "projects/_/buckets/${module.storage.buckets.data_bucket}/objects"
}

resource "google_project_iam_custom_role" "metadata_reader" {
  project     = local.project_id
  role_id     = "mlChallengerMetadataReader"
  title       = "Model Lifecycle Vertex metadata reader"
  permissions = ["aiplatform.metadataStores.get"]
  depends_on  = [google_project_service.api]
}

resource "google_project_iam_member" "metadata_reader" {
  project = local.project_id
  role    = google_project_iam_custom_role.metadata_reader.name
  member  = local.runner
}

resource "google_artifact_registry_repository_iam_member" "template_reader" {
  project    = local.project_id
  location   = local.region
  repository = google_artifact_registry_repository.templates.repository_id
  role       = "roles/artifactregistry.reader"
  member     = local.runner
}

resource "google_storage_managed_folder" "pipelines" {
  bucket          = module.storage.buckets.artifact_bucket
  name            = "pipelines/"
  deletion_policy = "PREVENT"
}

resource "google_storage_bucket_iam_member" "artifact_bucket_reader" {
  bucket = module.storage.buckets.artifact_bucket
  role   = "roles/storage.bucketViewer"
  member = local.runner
}

resource "google_storage_managed_folder_iam_member" "pipeline_artifacts" {
  bucket         = google_storage_managed_folder.pipelines.bucket
  managed_folder = google_storage_managed_folder.pipelines.name
  role           = "roles/storage.objectUser"
  member         = local.runner
}

# The publisher puts the data, assignment and model-input manifests next to the
# split partitions. The runner may read training rows for its own project only.
resource "google_storage_bucket_iam_member" "training" {
  for_each = toset(["hospitalization-30d", "hospitalization-60d", "hospitalization-90d"])
  bucket   = module.storage.buckets.data_bucket
  role     = "roles/storage.objectViewer"
  member   = local.runner
  condition {
    title = "${each.key}-training"
    expression = join(" || ", [
      "(resource.name.startsWith('${local.data_root}/${each.key}/model_input_manifests/') && resource.name.endsWith('.json'))",
      "((resource.name.startsWith('${local.data_root}/${each.key}/datasets/') || resource.name.startsWith('${local.data_root}/${each.key}/assignments/')) && resource.name.endsWith('/manifest.json'))",
      "(resource.name.startsWith('${local.data_root}/${each.key}/model_inputs/assignment_version=') && resource.name.extract('/split={partition}/') == 'training')",
    ])
  }
}

output "environment" {
  description = "Resource locations for publication, pipeline submission, and the application cutover."
  value = {
    project_id          = local.project_id
    project_number      = data.terraform_remote_state.hierarchy.outputs.projects[terraform.workspace].project_number
    region              = local.region
    dataset_id          = module.storage.bigquery_dataset_id
    data_bucket         = module.storage.buckets.data_bucket
    artifact_bucket     = module.storage.buckets.artifact_bucket
    pipeline_root       = terraform.workspace == "dev" ? "gs://${google_storage_bucket.training_runs[0].name}/pipelines/" : "gs://${google_storage_managed_folder.pipelines.bucket}/${google_storage_managed_folder.pipelines.name}"
    evaluator_email     = google_service_account.evaluator.email
    runner_email        = google_service_account.runner.email
    metadata_store      = google_vertex_ai_metadata_store.default.id
    template_repository = google_artifact_registry_repository.templates.repository_id
  }
}

# Vertex checks storage.objects.get and create on the whole output bucket before it starts a run.
# Dev writes to its own pipeline-runs bucket. QA and Prod rerun training under pipelines/ in the
# artifacts bucket. objectCreator cannot overwrite or delete, so existing artifacts stay immutable.
resource "google_storage_bucket_iam_member" "runner_artifact_bucket" {
  for_each = terraform.workspace == "dev" ? toset([]) : toset(["roles/storage.objectViewer", "roles/storage.objectCreator"])
  bucket   = module.storage.buckets.artifact_bucket
  role     = each.value
  member   = local.runner
}
