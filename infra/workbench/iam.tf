locals {
  app_iam = { for k, v in local.principals : k => v if local.provision }
  impersonation = merge([for key, r in local.routes : {
    for pair in setproduct(keys(local.principals), ["submitter", "evaluator"]) :
    "${key}/${pair[0]}/${pair[1]}" => { caller = pair[0], target = "${key}/${pair[1]}" }
  }]...)
  # Access to model inputs and outputs is at a separate bucket boundary per route.
  # Never infer isolation from the path segment in an object URI.
  bucket_grants = merge([for key, r in local.routes : {
    for pair in setproduct(["evaluator", "runner"], ["data", "artifacts"]) :
    "${key}/${pair[0]}/${pair[1]}" => { account = "${key}/${pair[0]}", bucket = "${key}/${pair[1]}" }
    if pair[1] == "artifacts" || r.create_synthetic_data_bucket || r.manage_publisher_reader_iam
  }]...)
  readers = merge([for key, r in local.routes : {
    for owner in toset([r.artifact_project, r.data_project]) :
    "${key}/${owner}" => { project = owner, account = "${key}/evaluator" }
    if owner == r.artifact_project || r.manage_publisher_reader_iam || r.create_synthetic_data_bucket
  }]...)
}

resource "google_project_iam_member" "authority" {
  for_each = local.app_iam
  project  = var.catalog.coordination_project
  role     = "roles/datastore.user"
  member   = local.members[each.key]
  condition {
    title       = "${var.name}-database"
    expression  = "resource.name == 'projects/${var.catalog.coordination_project}/databases/${var.catalog.database}'"
    description = "Transactions and reconciliation in the single operational database"
  }
  depends_on = [google_service_account.accounts, google_firestore_database.authority]
}

resource "google_project_iam_member" "query" {
  for_each   = local.app_iam
  project    = var.catalog.query_project
  role       = "roles/bigquery.jobUser"
  member     = local.members[each.key]
  depends_on = [google_service_account.accounts]
}

resource "google_bigquery_dataset_iam_member" "catalog_reader" {
  for_each   = local.app_iam
  project    = var.catalog.project
  dataset_id = google_bigquery_dataset.catalog[0].dataset_id
  role       = "roles/bigquery.dataViewer"
  member     = local.members[each.key]
  depends_on = [google_service_account.accounts]
}

resource "google_project_iam_custom_role" "projection" {
  count       = local.provision ? 1 : 0
  project     = var.catalog.project
  role_id     = "${local.role_prefix}_append"
  title       = "${var.name} project outbox"
  permissions = ["bigquery.tables.updateData"]
  depends_on  = [google_project.new, google_project_service.api]
}

resource "google_bigquery_table_iam_member" "writer" {
  count      = local.provision ? 1 : 0
  project    = var.catalog.project
  dataset_id = google_bigquery_dataset.catalog[0].dataset_id
  table_id   = google_bigquery_table.raw[0].table_id
  role       = google_project_iam_custom_role.projection[0].name
  member     = local.members.worker
  depends_on = [google_service_account.accounts]
}

resource "google_service_account_iam_member" "impersonation" {
  for_each           = local.impersonation
  service_account_id = google_service_account.accounts[each.value.target].name
  member             = local.members[each.value.caller]
  role               = "roles/iam.serviceAccountTokenCreator"
}

resource "google_service_account_iam_member" "act_as" {
  for_each           = local.routes
  service_account_id = google_service_account.accounts["${each.key}/runner"].name
  member             = local.members["${each.key}/submitter"]
  role               = "roles/iam.serviceAccountUser"
}

resource "google_service_account_iam_member" "cross_project_runner" {
  for_each           = { for k, r in local.routes : k => r if local.accounts["${k}/runner"].project != r.project }
  service_account_id = google_service_account.accounts["${each.key}/runner"].name
  member             = "serviceAccount:${google_project_service_identity.vertex[each.value.project].email}"
  role               = "roles/iam.serviceAccountTokenCreator"
}

resource "google_project_iam_custom_role" "submit" {
  for_each = local.provision ? local.execution_projects : toset([])
  project  = each.key
  role_id  = "${local.role_prefix}_submit"
  title    = "${var.name} submit and observe Vertex jobs"
  permissions = [
    "aiplatform.pipelineJobs.create", "aiplatform.pipelineJobs.get", "aiplatform.pipelineJobs.cancel",
    "aiplatform.metadataStores.get", "aiplatform.customJobs.get",
    "resourcemanager.projects.get", "serviceusage.services.use"
  ]
  depends_on = [google_project.new, google_project_service.api]
}

resource "google_project_iam_member" "submit" {
  for_each   = local.routes
  project    = each.value.project
  role       = google_project_iam_custom_role.submit[each.value.project].name
  member     = local.members["${each.key}/submitter"]
  depends_on = [google_service_account.accounts]
}

resource "google_project_iam_custom_role" "runtime" {
  for_each    = local.provision ? local.execution_projects : toset([])
  project     = each.key
  role_id     = "${local.role_prefix}_metadata"
  title       = "${var.name} pipeline metadata"
  permissions = ["aiplatform.metadataStores.get"]
  depends_on  = [google_project.new, google_project_service.api]
}

resource "google_project_iam_member" "runtime" {
  for_each   = local.routes
  project    = each.value.project
  role       = google_project_iam_custom_role.runtime[each.value.project].name
  member     = local.members["${each.key}/runner"]
  depends_on = [google_service_account.accounts]
}

resource "google_project_iam_custom_role" "owner" {
  for_each    = toset([for grant in values(local.readers) : grant.project])
  project     = each.key
  role_id     = "${local.role_prefix}_verify_owner"
  title       = "${var.name} verify resource owners"
  permissions = ["resourcemanager.projects.get"]
  depends_on  = [google_project.new, google_project_service.api]
}

resource "google_project_iam_member" "owner" {
  for_each   = local.readers
  project    = each.value.project
  role       = google_project_iam_custom_role.owner[each.value.project].name
  member     = local.members[each.value.account]
  depends_on = [google_service_account.accounts]
}

resource "google_storage_bucket_iam_member" "object_read" {
  for_each   = local.bucket_grants
  bucket     = local.buckets[each.value.bucket].name
  member     = local.members[each.value.account]
  role       = "roles/storage.objectViewer"
  depends_on = [google_storage_bucket.private, google_service_account.accounts]
}

resource "google_storage_bucket_iam_member" "bucket_read" {
  for_each   = local.bucket_grants
  bucket     = local.buckets[each.value.bucket].name
  member     = local.members[each.value.account]
  role       = "roles/storage.bucketViewer"
  depends_on = [google_storage_bucket.private, google_service_account.accounts]
}

resource "google_storage_bucket_iam_member" "object_create" {
  for_each   = { for key, grant in local.bucket_grants : key => grant if endswith(grant.bucket, "/artifacts") }
  bucket     = local.buckets[each.value.bucket].name
  member     = local.members[each.value.account]
  role       = "roles/storage.objectCreator"
  depends_on = [google_storage_bucket.private, google_service_account.accounts]
}

resource "google_artifact_registry_repository_iam_member" "runtime" {
  for_each   = local.routes
  project    = var.registry.project
  location   = var.registry.region
  repository = google_artifact_registry_repository.registry["images"].repository_id
  role       = "roles/artifactregistry.reader"
  member     = local.members["${each.key}/runner"]
  depends_on = [google_service_account.accounts]
}

resource "google_artifact_registry_repository_iam_member" "template" {
  for_each   = local.routes
  project    = var.registry.project
  location   = var.registry.region
  repository = google_artifact_registry_repository.registry["templates"].repository_id
  role       = "roles/artifactregistry.reader"
  member     = local.members["${each.key}/submitter"]
  depends_on = [google_service_account.accounts]
}

resource "google_artifact_registry_repository_iam_member" "vertex_pull" {
  for_each   = google_project_service_identity.vertex
  project    = var.registry.project
  location   = var.registry.region
  repository = google_artifact_registry_repository.registry["images"].repository_id
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${each.value.email}"
}

# Vertex validates pulls as the custom code service agent as well as the
# platform agent. Give each execution project read access only to the image
# repository. The project number comes from the provisioned service identity.
resource "google_artifact_registry_repository_iam_member" "vertex_custom_code_pull" {
  for_each   = google_project_service_identity.vertex
  project    = var.registry.project
  location   = var.registry.region
  repository = google_artifact_registry_repository.registry["images"].repository_id
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${replace(each.value.email, "@gcp-sa-aiplatform.", "@gcp-sa-aiplatform-cc.")}"

  lifecycle {
    precondition {
      condition     = can(regex("^service-[0-9]+@gcp-sa-aiplatform\\.iam\\.gserviceaccount\\.com$", each.value.email))
      error_message = "Verify the Vertex service identity for this execution project before granting image access."
    }
  }
}

# The Healthpipe trainer conditionally replaces its live state markers. Restrict
# replacement to those names and disposable KFP scratch. The archive inventory,
# fitted models and preprocessing are always read back by exact generation.
resource "google_storage_bucket_iam_member" "active_writes" {
  for_each = local.routes
  bucket   = google_storage_bucket.private["${each.key}/artifacts"].name
  member   = local.members["${each.key}/runner"]
  role     = "roles/storage.objectUser"
  condition {
    title = "${var.name}-mutable-markers"
    expression = join(" || ", [
      "resource.name.startsWith('projects/_/buckets/${each.value.artifact_bucket}/objects/${each.value.pipeline_prefix}/')",
      join(" && ", [
        "resource.name.startsWith('projects/_/buckets/${each.value.artifact_bucket}/objects/${each.value.artifact_prefix}/')",
        "(${join(" || ", [for file in ["state.json", "inventory.json", "events.jsonl"] : "resource.name.endsWith('/${file}')"])})"
      ])
    ])
  }
  depends_on = [google_service_account.accounts]
}

resource "google_service_account" "test_publisher" {
  count        = var.create_test_publisher ? 1 : 0
  project      = var.application.project
  account_id   = "${var.name}-publisher"
  display_name = "${var.name} synthetic publisher"
  depends_on   = [google_project_service.api]
}

# No default publisher. Optional test credentials can write only to the new
# synthetic input buckets, never to the external team's publication storage.
resource "google_storage_bucket_iam_member" "synthetic_publisher" {
  for_each = merge([for key, route in local.routes : {
    for role in ["roles/storage.bucketViewer", "roles/storage.objectCreator", "roles/storage.objectViewer"] :
    "${key}/${role}" => { route = key, role = role }
    if route.create_synthetic_data_bucket && (var.synthetic_publisher != null || var.create_test_publisher)
  }]...)
  bucket = google_storage_bucket.private["${each.value.route}/data"].name
  member = var.create_test_publisher ? "serviceAccount:${google_service_account.test_publisher[0].email}" : var.synthetic_publisher
  role   = each.value.role
}
