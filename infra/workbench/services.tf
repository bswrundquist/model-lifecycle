locals {
  monthly_reports = flatten([for id, report in var.monthly_reports : [
    for model in sort(tolist(report.models)) : {
      id          = id
      model       = model
      environment = local.resources[report.route].environment
      uri         = "${local.resources[report.route].dataRoot}/synthetic/dev/encounters-v1/through-${report.through}.json#${report.generation}"
      dataProject = local.resources[report.route].dataProject
      sha256      = report.sha256
    }
  ] if contains(keys(local.resources), report.route)])

  runtime_environment = {
    WB_MODE         = "cloud"
    WB_ROOT         = "/tmp/workbench"
    WB_STORE        = jsonencode(local.store)
    WB_AUTH_FILE    = "/etc/workbench/auth.json"
    WB_RUNTIMES     = jsonencode(var.application.runtimes)
    HEALTHPIPE_ROOT = var.application.healthpipe_root
  }
}

resource "google_secret_manager_secret_iam_member" "git" {
  for_each   = local.deploy ? toset([for ref in values(var.application.git_secrets) : ref.secret]) : toset([])
  project    = var.application.project
  secret_id  = each.key
  role       = "roles/secretmanager.secretAccessor"
  member     = local.members.api
  depends_on = [google_service_account.accounts]
}

resource "google_secret_manager_secret_iam_member" "policy" {
  for_each   = { for k, v in local.principals : k => v if local.deploy }
  project    = var.application.project
  secret_id  = var.application.auth_secret
  role       = "roles/secretmanager.secretAccessor"
  member     = local.members[each.key]
  depends_on = [google_service_account.accounts]
}

resource "google_project_service_identity" "run" {
  provider   = google-beta
  count      = local.deploy && var.application.registry_pull ? 1 : 0
  project    = var.application.project
  service    = "run.googleapis.com"
  depends_on = [google_project.new, google_project_service.api]
}

resource "google_artifact_registry_repository_iam_member" "app_pull" {
  count      = local.deploy && var.application.registry_pull ? 1 : 0
  project    = var.registry.project
  location   = var.registry.region
  repository = google_artifact_registry_repository.registry["images"].repository_id
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${google_project_service_identity.run[0].email}"
}

resource "google_cloud_run_v2_service" "api" {
  count               = local.deploy ? 1 : 0
  name                = "${var.name}-api"
  project             = var.application.project
  location            = var.application.region
  ingress             = var.application.iap ? "INGRESS_TRAFFIC_ALL" : "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  iap_enabled         = var.application.iap
  deletion_protection = true
  template {
    service_account                  = google_service_account.accounts["api"].email
    encryption_key                   = var.application.encryption_key
    timeout                          = "900s"
    max_instance_request_concurrency = 8
    scaling { max_instance_count = var.application.api_max_instances }
    dynamic "vpc_access" {
      for_each = var.application.connector == null ? [] : [var.application.connector]
      content { connector = vpc_access.value }
    }
    volumes {
      name = "policy"
      secret {
        secret = var.application.auth_secret
        items {
          path    = "auth.json"
          version = var.application.auth_version
        }
      }
    }
    dynamic "volumes" {
      for_each = var.application.git_secrets
      content {
        name = "git-${volumes.key}"
        secret {
          secret = volumes.value.secret
          items {
            path    = "credential.json"
            version = volumes.value.version
          }
        }
      }
    }
    containers {
      image = var.application.image
      args  = ["npm", "run", "wb:api"]
      ports { container_port = 8080 }
      resources { limits = { cpu = "2", memory = "4Gi" } }
      dynamic "env" {
        for_each = merge(local.runtime_environment, length(local.monthly_reports) > 0 ? {
          WB_MONTHLY_REPORTS = jsonencode(local.monthly_reports)
        } : {})
        content {
          name  = env.key
          value = env.value
        }
      }
      volume_mounts {
        name       = "policy"
        mount_path = "/etc/workbench"
      }
      dynamic "volume_mounts" {
        for_each = var.application.git_secrets
        content {
          name       = "git-${volume_mounts.key}"
          mount_path = "/etc/git-credentials/${volume_mounts.key}"
        }
      }
      startup_probe {
        period_seconds    = 5
        failure_threshold = 20
        http_get { path = "/readyz" }
      }
      liveness_probe {
        period_seconds = 30
        http_get { path = "/healthz" }
      }
    }
  }
  depends_on = [
    google_secret_manager_secret_iam_member.git,
    google_secret_manager_secret_iam_member.policy, google_artifact_registry_repository_iam_member.app_pull,
    google_project_iam_member.authority, google_bigquery_table.reports, google_bigquery_dataset_iam_member.catalog_reader,
    google_project_iam_member.query, google_service_account_iam_member.impersonation
  ]
}

resource "google_cloud_run_v2_service_iam_member" "gateway" {
  count    = local.deploy ? 1 : 0
  project  = var.application.project
  location = var.application.region
  name     = google_cloud_run_v2_service.api[0].name
  role     = "roles/run.invoker"
  member   = var.application.iap ? "serviceAccount:${google_project_service_identity.iap[0].email}" : var.application.gateway
}

resource "google_cloud_run_v2_worker_pool" "worker" {
  count               = local.deploy ? 1 : 0
  name                = "${var.name}-worker"
  project             = var.application.project
  location            = var.application.region
  deletion_protection = true
  scaling {
    scaling_mode          = "MANUAL"
    manual_instance_count = var.application.worker_count
  }
  template {
    service_account = google_service_account.accounts["worker"].email
    encryption_key  = var.application.encryption_key
    dynamic "vpc_access" {
      for_each = var.application.connector == null ? [] : [var.application.connector]
      content { connector = vpc_access.value }
    }
    volumes {
      name = "policy"
      secret {
        secret = var.application.auth_secret
        items {
          path    = "auth.json"
          version = var.application.auth_version
        }
      }
    }
    containers {
      image = var.application.image
      args  = ["npm", "run", "wb:worker"]
      resources { limits = { cpu = "2", memory = "8Gi" } }
      dynamic "env" {
        for_each = merge(local.runtime_environment, var.application.backlog_seconds == null ? {} : {
          WB_BACKLOG_SECONDS = tostring(var.application.backlog_seconds)
        })
        content {
          name  = env.key
          value = env.value
        }
      }
      volume_mounts {
        name       = "policy"
        mount_path = "/etc/workbench"
      }
      startup_probe {
        period_seconds    = 5
        failure_threshold = 20
        http_get {
          path = "/readyz"
          port = 8080
        }
      }
      liveness_probe {
        period_seconds = 30
        http_get {
          path = "/healthz"
          port = 8080
        }
      }
    }
  }
  depends_on = [
    google_secret_manager_secret_iam_member.policy, google_artifact_registry_repository_iam_member.app_pull,
    google_project_iam_member.authority, google_bigquery_table.reports, google_bigquery_dataset_iam_member.catalog_reader,
    google_bigquery_table_iam_member.writer, google_project_iam_member.query, google_service_account_iam_member.impersonation
  ]
}

resource "google_project_service_identity" "iap" {
  provider   = google-beta
  count      = local.provision && var.application.iap ? 1 : 0
  project    = var.application.project
  service    = "iap.googleapis.com"
  depends_on = [google_project.new, google_project_service.api]
}

resource "google_iap_web_cloud_run_service_iam_member" "access" {
  for_each               = local.deploy && var.application.iap ? var.application.iap_members : toset([])
  project                = var.application.project
  location               = var.application.region
  cloud_run_service_name = google_cloud_run_v2_service.api[0].name
  role                   = "roles/iap.httpsResourceAccessor"
  member                 = each.value
  depends_on             = [google_cloud_run_v2_service_iam_member.gateway]
}

# A dedicated builder can read only submitted source, publish images and write logs.
# It has no access to operational state, training inputs or deployment secrets.
locals {
  build = local.provision && var.application.build_bucket != null
}

resource "google_service_account" "builder" {
  count        = local.build ? 1 : 0
  project      = var.application.project
  account_id   = "${var.name}-builder"
  display_name = "${var.name} Cloud Build"
  depends_on   = [google_project_service.api]
}

resource "google_storage_bucket" "source" {
  count                       = local.build ? 1 : 0
  name                        = var.application.build_bucket
  project                     = var.application.project
  location                    = var.application.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  lifecycle_rule {
    action { type = "Delete" }
    condition { age = 7 }
  }
  depends_on = [google_project_service.api]
}

resource "google_storage_bucket_iam_member" "build_source" {
  count  = local.build ? 1 : 0
  bucket = google_storage_bucket.source[0].name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.builder[0].email}"
}

resource "google_project_iam_member" "build_logging" {
  count   = local.build ? 1 : 0
  project = var.application.project
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.builder[0].email}"
}

resource "google_artifact_registry_repository_iam_member" "build_images" {
  count      = local.build ? 1 : 0
  project    = var.registry.project
  location   = var.registry.region
  repository = google_artifact_registry_repository.registry["images"].repository_id
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.builder[0].email}"
}
