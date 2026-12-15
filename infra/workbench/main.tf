provider "google" {
  project = var.application.project
  region  = var.application.region
}

provider "google-beta" {
  project = var.application.project
  region  = var.application.region
}

locals {
  provision   = var.mode == "provision"
  inspect     = var.mode == "attach" && var.verify_existing
  deploy      = local.provision && var.application.image != null
  role_prefix = replace(var.name, "-", "_")
  routes      = { for key, route in var.routes : key => route if local.provision }
  route_accounts = merge([for key, route in var.routes : {
    for role in ["runner", "evaluator", "submitter"] : "${key}/${role}" => {
      account = route[role]
      project = coalesce(route["${role}_project"], route.project)
      email   = "${route[role]}@${coalesce(route["${role}_project"], route.project)}.iam.gserviceaccount.com"
    }
  }]...)
  principals = {
    api    = var.application.api_account
    worker = var.application.worker_account
  }
  accounts = merge(local.route_accounts, {
    for role, account in local.principals : role => {
      account = account
      project = var.application.project
      email   = "${account}@${var.application.project}.iam.gserviceaccount.com"
    }
  })
  members = { for key, entry in local.accounts : key => "serviceAccount:${entry.email}" }
  # A single default metadata store is shared by all workloads in a project and region.
  execution          = { for route in values(var.routes) : "${route.project}/${route.region}" => route... }
  execution_projects = toset([for route in values(var.routes) : route.project])
  owner_projects     = toset(flatten([for route in values(var.routes) : [route.artifact_project, route.data_project]]))
  owned_bucket_projects = toset(concat(
    [for route in values(var.routes) : route.artifact_project],
    [for route in values(var.routes) : route.data_project if route.create_synthetic_data_bucket]
  ))
  identity_projects = toset([for account in values(local.accounts) : account.project])
  projects = setunion(local.owner_projects, local.execution_projects, local.identity_projects, toset([
    var.application.project, var.registry.project, var.catalog.coordination_project, var.catalog.project, var.catalog.query_project,
  ]))
  api_sets = concat([
    { project = var.application.project, apis = ["run", "iam", "iamcredentials", "secretmanager"] },
    { project = var.registry.project, apis = ["artifactregistry"] },
    { project = var.catalog.coordination_project, apis = ["firestore"] },
    { project = var.catalog.project, apis = ["bigquery"] },
    { project = var.catalog.query_project, apis = ["bigquery"] },
    ], var.application.iap ? [{ project = var.application.project, apis = ["iap"] }] : [],
    var.application.build_bucket != null ? [{ project = var.application.project, apis = ["cloudbuild", "storage", "logging"] }] : [],
    local.monitor_worker ? [{ project = var.application.project, apis = ["monitoring", "logging"] }] : [],
    local.monitor_firestore ? [{ project = var.catalog.coordination_project, apis = ["monitoring"] }] : [],
    [for p in local.execution_projects : { project = p, apis = ["aiplatform", "iam", "iamcredentials", "logging"] }],
    [for p in local.identity_projects : { project = p, apis = ["iam", "iamcredentials"] }],
  [for p in local.owned_bucket_projects : { project = p, apis = ["storage"] }])
  services = toset(flatten([for item in local.api_sets : [for api in item.apis : "${item.project}/${api}.googleapis.com"]]))
  registry = { images = var.registry.images, templates = var.registry.templates }
  buckets = merge(
    { for key, r in var.routes : "${key}/artifacts" => {
      name           = r.artifact_bucket, project = r.artifact_project, region = r.region, key = r.bucket_key,
      retention_days = r.retention_days, environment = r.environment, own = true
    } },
    { for key, r in var.routes : "${key}/data" => {
      name           = r.data_bucket, project = r.data_project, region = r.region, key = r.data_bucket_key,
      retention_days = r.retention_days, environment = r.environment, own = r.create_synthetic_data_bucket
    } }
  )
}

resource "google_project" "new" {
  for_each            = var.create_projects
  project_id          = each.key
  name                = each.value.name
  folder_id           = each.value.folder_id
  org_id              = each.value.org_id
  billing_account     = each.value.billing_account
  auto_create_network = false
  deletion_policy     = "PREVENT"
  labels              = { application = var.name }
  lifecycle {
    prevent_destroy = true
    precondition {
      condition     = contains(local.projects, each.key)
      error_message = "A new project must belong to the configured application or a route."
    }
  }
}

resource "google_project_service" "api" {
  for_each           = local.provision && var.enable_services ? local.services : toset([])
  project            = split("/", each.key)[0]
  service            = split("/", each.key)[1]
  disable_on_destroy = false
  depends_on         = [google_project.new]
}

resource "google_service_account" "accounts" {
  for_each     = { for k, v in local.accounts : k => v if local.provision }
  project      = each.value.project
  account_id   = each.value.account
  display_name = "${var.name} ${each.key}"
  depends_on   = [google_project.new, google_project_service.api]
}

resource "google_project_service_identity" "vertex" {
  provider   = google-beta
  for_each   = local.provision ? local.execution_projects : toset([])
  project    = each.key
  service    = "aiplatform.googleapis.com"
  depends_on = [google_project.new, google_project_service.api]
}

resource "google_project_iam_member" "vertex" {
  for_each = var.manage_vertex_agent_grants ? google_project_service_identity.vertex : {}
  project  = each.key
  role     = "roles/aiplatform.serviceAgent"
  member   = "serviceAccount:${each.value.email}"
}

resource "google_vertex_ai_metadata_store" "default" {
  provider        = google-beta
  for_each        = { for k, v in local.execution : k => v[0] if local.provision && v[0].create_metadata_store }
  project         = each.value.project
  region          = each.value.region
  name            = "default"
  description     = "${var.name} pipeline metadata"
  deletion_policy = "PREVENT"
  depends_on      = [google_project_iam_member.vertex]
  lifecycle { prevent_destroy = true }
}

resource "google_artifact_registry_repository" "registry" {
  for_each        = { for k, v in local.registry : k => v if local.provision }
  project         = var.registry.project
  location        = var.registry.region
  repository_id   = each.value
  format          = each.key == "images" ? "DOCKER" : "KFP"
  kms_key_name    = var.registry.kms_key
  deletion_policy = "PREVENT"
  dynamic "docker_config" {
    for_each = each.key == "images" ? [1] : []
    content { immutable_tags = true }
  }
  depends_on = [google_project.new, google_project_service.api]
  lifecycle { prevent_destroy = true }
}

resource "google_storage_bucket" "private" {
  for_each                    = { for k, v in local.buckets : k => v if local.provision && v.own }
  name                        = each.value.name
  project                     = each.value.project
  location                    = each.value.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  deletion_policy             = "PREVENT"
  labels                      = { application = var.name, environment = each.value.environment }
  versioning { enabled = true }
  soft_delete_policy { retention_duration_seconds = each.value.retention_days * 86400 }
  dynamic "encryption" {
    for_each = each.value.key == null ? [] : [each.value.key]
    content { default_kms_key_name = encryption.value }
  }
  depends_on = [google_project.new, google_project_service.api]
  lifecycle { prevent_destroy = true }
}
