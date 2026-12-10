terraform {
  required_version = ">= 1.5, < 2.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 7.0"
    }
  }
}

variable "project_id_prefix" {
  description = "Prefix for the globally unique Dev, QA, and Prod project IDs."
  type        = string
  default     = "ml-lifecycle"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,23}[a-z0-9]$", var.project_id_prefix))
    error_message = "Use a 3–25 character lowercase project prefix starting with a letter and ending in a letter or digit."
  }
}

variable "billing_account_id" {
  description = "Open Cloud Billing account for the three Model Lifecycle projects."
  type        = string
  validation {
    condition     = can(regex("^[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{6}$", var.billing_account_id))
    error_message = "Supply the billing account ID without the billingAccounts/ prefix."
  }
}

resource "google_project" "environment" {
  for_each        = { dev = "Dev", qa = "QA", prod = "Prod" }
  name            = "Model Lifecycle ${each.value}"
  project_id      = "${var.project_id_prefix}-${each.key}"
  labels          = { environment = each.key }
  billing_account = var.billing_account_id
}

output "projects" {
  description = "Cloud project IDs and numbers for the environment resource mapping."
  value = { for stage, project in google_project.environment : stage => {
    project_id     = project.project_id
    project_number = project.number
  } }
}
