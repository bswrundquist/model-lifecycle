locals {
  sql_dir        = "${path.module}/../../bigquery/workbench"
  catalog_prefix = "${var.catalog.project}.${var.catalog.dataset}"
  table_views    = jsondecode(file("${local.sql_dir}/views.json"))
  base_queries   = { for name in ["integrity", "canonical", "current", "conflicts"] : name => replace(file("${local.sql_dir}/${name}.sql"), "__CATALOG__", local.catalog_prefix) }
  detail_queries = {
    for name in fileset("${local.sql_dir}/detail", "*.sql") : trimsuffix(name, ".sql") => replace(file("${local.sql_dir}/detail/${name}"), "__CATALOG__", local.catalog_prefix)
  }
  history_queries = {
    for name, view in local.table_views : name => replace(
      replace(replace(file("${local.sql_dir}/history.sql"), "__CATALOG__", local.catalog_prefix), "__KIND__", view.kind),
      "__COLUMNS__",
      join(",\n  ", [
        for alias, selector in view.columns : length(split(":", selector)) == 1 ?
        "JSON_VALUE(payload, '$.${selector}') AS ${alias}" :
        "SAFE_CAST(JSON_VALUE(payload, '$.${split(":", selector)[0]}') AS ${split(":", selector)[1]}) AS ${alias}"
      ])
    )
  }
}

resource "google_firestore_database" "authority" {
  count                             = local.provision ? 1 : 0
  project                           = var.catalog.coordination_project
  name                              = var.catalog.database
  location_id                       = var.catalog.database_region
  type                              = "FIRESTORE_NATIVE"
  concurrency_mode                  = "PESSIMISTIC"
  point_in_time_recovery_enablement = "POINT_IN_TIME_RECOVERY_ENABLED"
  delete_protection_state           = "DELETE_PROTECTION_ENABLED"
  deletion_policy                   = "PREVENT"
  dynamic "cmek_config" {
    for_each = var.catalog.firestore_key == null ? [] : [var.catalog.firestore_key]
    content { kms_key_name = cmek_config.value }
  }
  depends_on = [google_project.new, google_project_service.api]
  lifecycle { prevent_destroy = true }
}

resource "google_bigquery_dataset" "catalog" {
  count                      = local.provision ? 1 : 0
  project                    = var.catalog.project
  dataset_id                 = var.catalog.dataset
  location                   = var.catalog.location
  description                = "Shared approved Model Lifecycle metadata. No row-level data."
  delete_contents_on_destroy = false
  labels                     = { application = var.name }
  dynamic "default_encryption_configuration" {
    for_each = var.catalog.bigquery_key == null ? [] : [var.catalog.bigquery_key]
    content { kms_key_name = default_encryption_configuration.value }
  }
  depends_on = [google_project.new, google_project_service.api]
  lifecycle { prevent_destroy = true }
}

resource "google_bigquery_table" "raw" {
  count               = local.provision ? 1 : 0
  project             = var.catalog.project
  dataset_id          = google_bigquery_dataset.catalog[0].dataset_id
  table_id            = "wb_raw_v1"
  schema              = file("${local.sql_dir}/raw-v1.json")
  description         = "Append-only delivery attempts. Use wb_canonical_v1 for history."
  clustering          = ["kind", "model", "environment", "entity_id"]
  deletion_protection = true
  time_partitioning {
    type  = "DAY"
    field = "committed_at"
  }
  lifecycle { prevent_destroy = true }
}

resource "google_bigquery_table" "integrity" {
  count               = local.provision ? 1 : 0
  project             = var.catalog.project
  dataset_id          = google_bigquery_dataset.catalog[0].dataset_id
  table_id            = "wb_integrity_v1"
  deletion_protection = true
  view {
    query          = local.base_queries.integrity
    use_legacy_sql = false
  }
  depends_on = [google_bigquery_table.raw]
}

resource "google_bigquery_table" "canonical" {
  count               = local.provision ? 1 : 0
  project             = var.catalog.project
  dataset_id          = google_bigquery_dataset.catalog[0].dataset_id
  table_id            = "wb_canonical_v1"
  deletion_protection = true
  view {
    query          = local.base_queries.canonical
    use_legacy_sql = false
  }
  depends_on = [google_bigquery_table.integrity]
}

resource "google_bigquery_table" "reports" {
  for_each            = { for k, v in merge(local.history_queries, local.detail_queries, { current = local.base_queries.current, conflicts = local.base_queries.conflicts }) : k => v if local.provision }
  project             = var.catalog.project
  dataset_id          = google_bigquery_dataset.catalog[0].dataset_id
  table_id            = "wb_${each.key}_v1"
  deletion_protection = true
  view {
    query          = each.value
    use_legacy_sql = false
  }
  depends_on = [google_bigquery_table.canonical]
}
