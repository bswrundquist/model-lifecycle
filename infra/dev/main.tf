terraform {
  required_version = ">= 1.5, < 2.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 7.0"
    }
  }
}

variable "model_project" {
  description = "Model Lifecycle project that receives the challenger."
  type        = string
}
variable "runner_id" {
  description = "Account ID of the dedicated Dev pipeline runner."
  type        = string
}
provider "google" {
  project = local.topology.project_id
  region  = local.topology.region
}

locals {
  topology      = jsondecode(file("${path.module}/../environments.json"))
  inputs        = jsondecode(file("${path.module}/../../data/registered/model-inputs.json"))
  data_bucket   = split("/", trimprefix(local.inputs.manifest.uri, "gs://"))[0]
  assignment_id = basename(dirname(local.inputs.assignment.uri))
  object_root   = "projects/_/buckets/${local.data_bucket}/objects/"
  manifests     = [local.inputs.manifest.uri, local.inputs.dataset.uri, local.inputs.assignment.uri]
  manifest_rules = [
    for uri in local.manifests : "resource.name == '${local.object_root}${trimprefix(uri, "gs://${local.data_bucket}/")}'"
  ]
  training_prefix = "${local.object_root}${dirname(dirname(trimprefix(local.inputs.manifest.uri, "gs://${local.data_bucket}/")))}/model_inputs/assignment_version=${local.assignment_id}/split=training/"
  runner          = "serviceAccount:${google_service_account.runner.email}"
}

resource "google_service_account" "runner" {
  account_id   = var.runner_id
  display_name = "Model Lifecycle Dev challenger training"
}

resource "google_project_iam_custom_role" "metadata_reader" {
  role_id     = "mlChallengerMetadataReader"
  title       = "Model Lifecycle Vertex metadata reader"
  permissions = ["aiplatform.metadataStores.get"]
}

resource "google_project_iam_member" "metadata" {
  project = local.topology.project_id
  role    = google_project_iam_custom_role.metadata_reader.name
  member  = local.runner
}

resource "google_storage_bucket_iam_member" "training_inputs" {
  bucket = module.storage.buckets.data_bucket
  role   = "roles/storage.objectViewer"
  member = local.runner
  lifecycle {
    precondition {
      condition     = local.data_bucket == module.storage.buckets.data_bucket
      error_message = "The registered training manifest must belong to the Dev data bucket."
    }
  }
  condition {
    title      = "pinned_manifests_and_training_partition"
    expression = join(" || ", concat(local.manifest_rules, ["resource.name.startsWith('${local.training_prefix}')"]))
  }
}

module "storage" {
  source      = "../modules/environment_storage"
  environment = "dev"
}

moved {
  from = google_storage_bucket.artifacts
  to   = module.storage.google_storage_bucket.stage["artifact_bucket"]
}

# Adopt the bucket containing the published patient dataset and its pinned manifests.
import {
  to = module.storage.google_storage_bucket.stage["data_bucket"]
  id = "${local.topology.project_id}/${local.topology.environments.dev.data_bucket}"
}

resource "google_storage_bucket_iam_member" "artifact_access" {
  for_each = toset(["roles/storage.bucketViewer", "roles/storage.objectUser"])
  bucket   = module.storage.buckets.artifact_bucket
  role     = each.value
  member   = local.runner
}

output "runner_email" {
  value = google_service_account.runner.email
}
output "pipeline_root" {
  value = "gs://${module.storage.buckets.artifact_bucket}/${var.model_project}/vertex"
}
output "pipeline_project" {
  value = local.topology.project_id
}
output "region" {
  value = local.topology.region
}
output "model_project" {
  value = var.model_project
}

output "buckets" {
  description = "Dev data and model artifact bucket names."
  value       = module.storage.buckets
}

output "bigquery_dataset_id" {
  description = "Environment-specific BigQuery dataset ID for release workflows."
  value       = module.storage.bigquery_dataset_id
}

locals {
  horizon_inputs = {
    for horizon in ["60d", "90d"] : horizon => jsondecode(file("${path.module}/../../data/registered/model-inputs-${horizon}.json"))
  }
}

resource "google_storage_bucket_iam_member" "horizon_training" {
  for_each = local.horizon_inputs
  bucket   = module.storage.buckets.data_bucket
  role     = "roles/storage.objectViewer"
  member   = local.runner
  condition {
    title = "hospitalization_${each.key}_pinned_training_inputs"
    expression = join(" || ", [
      for ref in concat([each.value.manifest, each.value.dataset, each.value.assignment], [for obj in each.value.objects : obj if obj.split == "training"]) :
      "resource.name == '${local.object_root}${trimprefix(ref.uri, "gs://${local.data_bucket}/")}'"
    ])
  }
}
