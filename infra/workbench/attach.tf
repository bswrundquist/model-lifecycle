# Attach has zero resource instances. Data sources validate references without
# importing, renaming, taking IAM ownership or enabling services.
data "google_project" "existing" {
  for_each   = local.inspect ? local.projects : toset([])
  project_id = each.key
}

data "google_service_account" "existing" {
  for_each   = { for k, v in local.accounts : k => v if local.inspect }
  project    = each.value.project
  account_id = each.value.account
  lifecycle {
    postcondition {
      condition     = self.email == each.value.email && !self.disabled
      error_message = "A configured runtime, submitter, evaluator or app identity is disabled or unresolved."
    }
  }
}

data "google_storage_bucket" "existing" {
  for_each = { for k, v in local.buckets : k => v if local.inspect }
  name     = each.value.name
  lifecycle {
    postcondition {
      condition = (
        tostring(self.project_number) == tostring(data.google_project.existing[each.value.project].number) &&
        lower(self.location) == lower(each.value.region) &&
        self.uniform_bucket_level_access &&
        self.public_access_prevention == "enforced" &&
        (!endswith(each.key, "/artifacts") || try(self.versioning[0].enabled, false)) &&
        (each.value.key == null || try(self.encryption[0].default_kms_key_name == each.value.key, false))
      )
      error_message = "Verify bucket ownership, region, private uniform access, key identity and artifact versioning."
    }
  }
}

data "google_artifact_registry_repository" "existing" {
  for_each      = { for k, v in local.registry : k => v if local.inspect }
  project       = var.registry.project
  location      = var.registry.region
  repository_id = each.value
  lifecycle {
    postcondition {
      condition     = self.format == (each.key == "images" ? "DOCKER" : "KFP")
      error_message = "The configured registry has the wrong format."
    }
  }
}

data "google_bigquery_dataset" "existing" {
  count      = local.inspect ? 1 : 0
  project    = var.catalog.project
  dataset_id = var.catalog.dataset
  lifecycle {
    postcondition {
      condition     = lower(self.location) == lower(var.catalog.location)
      error_message = "The central dataset location differs from the configured query location."
    }
  }
}

data "google_bigquery_table" "existing" {
  for_each   = local.inspect ? toset(concat(["raw"], keys(local.base_queries), keys(local.history_queries), keys(local.detail_queries))) : toset([])
  project    = var.catalog.project
  dataset_id = var.catalog.dataset
  table_id   = "wb_${each.key}_v1"
  lifecycle {
    postcondition {
      condition     = self.type == (each.key == "raw" ? "TABLE" : "VIEW")
      error_message = "The existing central catalog is missing a required table or view."
    }
  }
}
