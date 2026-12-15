variable "operational_alerts" {
  description = "Route each enabled group to existing Monitoring channel resource names in the owning project. Empty groups are off. Attach only exports expected policies for verification."
  type = object({
    worker_channels         = optional(set(string), [])
    firestore_channels      = optional(set(string), [])
    firestore_errors_per_5m = optional(number, 5)
    existing_worker_pool    = optional(string)
  })
  default  = {}
  nullable = false
  validation {
    condition = alltrue([for group in [
      { project = var.application.project, channels = var.operational_alerts.worker_channels },
      { project = var.catalog.coordination_project, channels = var.operational_alerts.firestore_channels }
      ] : length(group.channels) <= 16 && alltrue([for channel in group.channels :
        can(regex("^projects/[a-z][a-z0-9-]{4,28}[a-z0-9]/notificationChannels/[1-9][0-9]*$", channel)) &&
        try(split("/", channel)[1] == group.project, false)
    ])])
    error_message = "Use up to 16 existing projects/PROJECT_ID/notificationChannels/NUMBER entries in the owning application or coordination project."
  }
  validation {
    condition = var.operational_alerts.firestore_errors_per_5m >= 1 && (
      floor(var.operational_alerts.firestore_errors_per_5m) == var.operational_alerts.firestore_errors_per_5m
    )
    error_message = "firestore_errors_per_5m must be a positive whole number."
  }
  validation {
    condition = var.mode == "attach" ? (
      var.operational_alerts.existing_worker_pool == null ||
      can(regex("^[a-z][a-z0-9-]{0,61}[a-z0-9]$", var.operational_alerts.existing_worker_pool))
      ) : (
      var.operational_alerts.existing_worker_pool == null &&
      (length(var.operational_alerts.worker_channels) == 0 || var.application.image != null)
    )
    error_message = "Specify existing_worker_pool only for attach. In provision mode configure the application image before enabling worker alerts."
  }
}

locals {
  monitor_worker    = length(var.operational_alerts.worker_channels) > 0
  monitor_firestore = length(var.operational_alerts.firestore_channels) > 0
  worker_pool_name  = coalesce(var.operational_alerts.existing_worker_pool, "${var.name}-worker")
  backlog_seconds   = coalesce(var.application.backlog_seconds, 300)

  # Log alerts fire on an event. Only the worker determines when the oldest
  # pending item has crossed the configured lag threshold.
  worker_events = {
    coordination = {
      operation = "coordination", status = "failed", severity = "ERROR"
      message   = "Check coordinator leases, Firestore access and the latest worker diagnostics. Reconcile the accepted job before considering another fit."
    }
    projection = {
      operation = "projection", status = "failed", severity = "ERROR"
      message   = "Inspect destination table access, catalog schema and the projection retry log. Preserve accepted commands and pending outbox records."
    }
    backlog = {
      operation = "projection", status = "backlog", severity = "WARNING"
      message   = "Oldest pending catalog event exceeded ${local.backlog_seconds} seconds. Check oldestPendingSeconds and projection throughput before a bounded reconciliation."
    }
    quarantine = {
      operation = "projection", status = "quarantined", severity = "CRITICAL"
      message   = "Inspect quarantined events against the authoritative revision and canonical digest. Preserve both records and investigate before any replay."
    }
  }
  worker_scope = join(" AND ", [
    "resource.type = \"cloud_run_worker_pool\"",
    "resource.labels.location = ${jsonencode(var.application.region)}",
    "resource.labels.worker_pool_name = ${jsonencode(local.worker_pool_name)}"
  ])
  log_alerts = { for key, event in local.worker_events : key => {
    project  = var.application.project
    channels = sort(tolist(var.operational_alerts.worker_channels))
    display  = "${var.name} / ${event.operation} ${event.status}"
    severity = event.severity
    message  = "${local.worker_pool_name} in ${var.application.region}. ${event.message}"
    filter = join(" AND ", [
      local.worker_scope,
      "resource.labels.project_id = ${jsonencode(var.application.project)}",
      "severity >= ERROR",
      "jsonPayload.operation = ${jsonencode(event.operation)}",
      "jsonPayload.status = ${jsonencode(event.status)}"
    ])
  } if local.monitor_worker }

  # Sum DELTA samples over all methods/statuses or all current pool revisions.
  # No group-by on revision names, so old revisions don't page after rollout.
  metric_alerts = {
    worker_health = {
      monitor    = local.monitor_worker
      project    = var.application.project
      channels   = sort(tolist(var.operational_alerts.worker_channels))
      display    = "${var.name} / worker unavailable"
      severity   = "CRITICAL"
      message    = "No successful probe of ${local.worker_pool_name} in ${var.application.region} for five minutes. Check pool instances, startup diagnostics and the latest revision."
      comparison = "COMPARISON_LT", threshold = 1, alignment = "60s", duration = "300s"
      filter = join(" AND ", [
        "project = ${jsonencode(var.application.project)}",
        "metric.type = \"run.googleapis.com/container/completed_probe_count\"",
        local.worker_scope, "metric.labels.is_healthy = true"
      ])
    }
    firestore_errors = {
      monitor  = local.monitor_firestore
      project  = var.catalog.coordination_project
      channels = sort(tolist(var.operational_alerts.firestore_channels))
      display  = "${var.name} / Firestore API errors"
      severity = "ERROR"
      message  = "${var.catalog.database} in ${var.catalog.database_region} recorded at least ${var.operational_alerts.firestore_errors_per_5m} API errors over five minutes. Group by response_code and api_method to check contention, permission denials and availability."
      # Monitoring supports strict greater-than for metric thresholds.
      comparison = "COMPARISON_GT", threshold = var.operational_alerts.firestore_errors_per_5m - 1, alignment = "300s", duration = "0s"
      filter = join(" AND ", [
        "project = ${jsonencode(var.catalog.coordination_project)}",
        "metric.type = \"firestore.googleapis.com/api/request_count\"",
        "resource.type = \"firestore.googleapis.com/Database\"",
        "resource.labels.location = ${jsonencode(var.catalog.database_region)}",
        "resource.labels.database_id = ${jsonencode(var.catalog.database)}",
        "metric.labels.response_code = monitoring.regex.full_match(\"(?i)(aborted|deadline_exceeded|unavailable|internal|resource_exhausted|permission_denied|unauthenticated|data_loss|failed_precondition|unknown)\")"
      ])
    }
  }
  alerts = merge(local.log_alerts, { for key, alert in local.metric_alerts : key => alert if alert.monitor })
}

resource "google_monitoring_alert_policy" "operational" {
  for_each              = { for key, alert in local.alerts : key => alert if local.provision }
  project               = each.value.project
  display_name          = each.value.display
  severity              = each.value.severity
  combiner              = "OR"
  enabled               = true
  user_labels           = { application = var.name, signal = each.key }
  notification_channels = each.value.channels
  documentation {
    content   = each.value.message
    mime_type = "text/markdown"
  }

  conditions {
    display_name = each.value.display
    dynamic "condition_matched_log" {
      for_each = contains(keys(local.log_alerts), each.key) ? [each.value] : []
      content {
        filter = condition_matched_log.value.filter
      }
    }
    dynamic "condition_threshold" {
      for_each = contains(keys(local.metric_alerts), each.key) ? [each.value] : []
      content {
        filter                  = condition_threshold.value.filter
        comparison              = condition_threshold.value.comparison
        threshold_value         = condition_threshold.value.threshold
        duration                = condition_threshold.value.duration
        evaluation_missing_data = each.key == "worker_health" ? "EVALUATION_MISSING_DATA_ACTIVE" : null
        aggregations {
          alignment_period     = condition_threshold.value.alignment
          per_series_aligner   = "ALIGN_SUM"
          cross_series_reducer = "REDUCE_SUM"
        }
        trigger { count = 1 }
      }
    }
  }
  alert_strategy {
    auto_close = "1800s"
    dynamic "notification_rate_limit" {
      for_each = contains(keys(local.log_alerts), each.key) ? [1] : []
      content { period = "300s" }
    }
  }

  depends_on = [google_project_service.api, google_firestore_database.authority, google_cloud_run_v2_worker_pool.worker]
}
