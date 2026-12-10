terraform {
  required_version = ">= 1.5, < 2.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 7.0"
    }
  }
}

module "storage" {
  source      = "../modules/environment_storage"
  environment = "prod"
}

output "buckets" {
  description = "Prod data and model artifact bucket names."
  value       = module.storage.buckets
}

output "bigquery_dataset_id" {
  description = "Environment-specific BigQuery dataset ID for release workflows."
  value       = module.storage.bigquery_dataset_id
}
