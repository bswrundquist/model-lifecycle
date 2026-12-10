variable "environment" {
  type        = string
  description = "Release environment that owns the data bucket, artifact bucket, and BigQuery dataset."
  validation {
    condition     = contains(["dev", "qa", "prod"], var.environment)
    error_message = "Choose dev, qa, or prod."
  }
}

variable "target" {
  type = object({
    project_id      = string
    region          = string
    dataset_id      = string
    data_bucket     = string
    artifact_bucket = string
  })
  default     = null
  description = "Explicit resource names for a standalone project. The shared-project roots use the existing environment mapping."
}

locals {
  topology       = jsondecode(file("${path.module}/../../environments.json"))
  shared_buckets = local.topology.environments[var.environment]
  target = var.target != null ? var.target : {
    project_id      = local.topology.project_id
    region          = local.topology.region
    dataset_id      = "${local.topology.bigquery_dataset_base}_${var.environment}"
    data_bucket     = local.shared_buckets.data_bucket
    artifact_bucket = local.shared_buckets.artifact_bucket
  }
  buckets = { data_bucket = local.target.data_bucket, artifact_bucket = local.target.artifact_bucket }
  names   = var.target != null ? values(local.buckets) : flatten([for stage in values(local.topology.environments) : values(stage)])
}

resource "google_storage_bucket" "stage" {
  for_each                    = local.buckets
  project                     = local.target.project_id
  location                    = upper(local.target.region)
  name                        = each.value
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  versioning {
    enabled = true
  }

  lifecycle {
    prevent_destroy = true
    precondition {
      condition     = length(local.names) == length(distinct(local.names))
      error_message = "Each environment and bucket purpose must have its own bucket name."
    }
  }
}

output "buckets" {
  description = "Data and model artifact bucket names for this environment."
  value       = { for purpose, bucket in google_storage_bucket.stage : purpose => bucket.name }
}
