terraform {
  required_version = ">= 1.9, < 2.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "7.46.2"
    }
    google-beta = {
      source  = "hashicorp/google-beta"
      version = "7.46.2"
    }
  }
}
