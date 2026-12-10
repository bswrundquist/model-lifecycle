terraform {
  required_version = ">= 1.5, < 2.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 7.0"
    }
    google-beta = {
      source  = "hashicorp/google-beta"
      version = "7.46.2"
    }
  }
}

# Each environment has a separate workspace and state file.
data "terraform_remote_state" "hierarchy" {
  backend = "local"
  config = {
    path = abspath("${path.module}/../hierarchy/terraform.tfstate")
  }
  lifecycle {
    postcondition {
      condition     = contains(keys(self.outputs.projects), terraform.workspace)
      error_message = "Select the dev, qa, or prod Terraform workspace for this root."
    }
  }
}

locals {
  project_id = data.terraform_remote_state.hierarchy.outputs.projects[terraform.workspace].project_id
  region     = "us-central1"
}

provider "google" {
  project = local.project_id
  region  = local.region
}

provider "google-beta" {
  project = local.project_id
  region  = local.region
}

resource "google_project_service" "api" {
  for_each = toset([
    "aiplatform.googleapis.com",
    "artifactregistry.googleapis.com",
    "bigquery.googleapis.com",
    "bigquerystorage.googleapis.com",
    "cloudbilling.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "compute.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "logging.googleapis.com",
    "monitoring.googleapis.com",
    "serviceusage.googleapis.com",
    "storage.googleapis.com",
  ])
  project            = local.project_id
  service            = each.key
  disable_on_destroy = false
}
