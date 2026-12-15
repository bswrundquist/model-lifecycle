variable "mode" {
  description = "Attach runs read-only data lookups. Provision owns only the newly declared resources."
  type        = string
  default     = "attach"
  validation {
    condition     = contains(["attach", "provision"], var.mode)
    error_message = "Choose attach or provision."
  }
}

variable "verify_existing" {
  type        = bool
  description = "Read existing resources in attach mode. Disable only for an offline plan. IAM and object generation checks also require verify.py."
  default     = true
}

variable "name" {
  type        = string
  description = "Isolated prefix for application resources and custom roles."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,18}[a-z0-9]$", var.name))
    error_message = "Use 4 to 20 lowercase letters, digits and hyphens."
  }
}

variable "create_projects" {
  description = "Opt-in project creation by project ID. Leave empty to use existing projects without importing them."
  type = map(object({
    name            = string
    billing_account = string
    org_id          = optional(string)
    folder_id       = optional(string)
  }))
  default = {}
  validation {
    condition     = alltrue([for p in values(var.create_projects) : (p.org_id == null) != (p.folder_id == null) && p.billing_account != ""]) && (var.mode == "provision" || length(var.create_projects) == 0)
    error_message = "Project creation needs provision mode, a billing account and exactly one organization or folder."
  }
}

variable "enable_services" {
  description = "Enable required services in owned projects. Disable if projects already have managed service enablement."
  type        = bool
  default     = false
}

variable "catalog" {
  description = "A single authority and central catalog. The query project pays for catalog reads."
  type = object({
    project              = string
    dataset              = string
    location             = string
    query_project        = string
    coordination_project = string
    database             = string
    database_region      = string
    max_query_bytes      = optional(string, "1073741824")
    min_group_size       = optional(number, 10)
    allow_free_text      = optional(bool, false)
    bigquery_key         = optional(string)
    firestore_key        = optional(string)
  })
  validation {
    condition = length(var.catalog.dataset) <= 1024 && can(regex("^[A-Za-z_][A-Za-z0-9_]*$", var.catalog.dataset)) && can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.catalog.project)) && (
      can(regex("^[a-z][a-z0-9-]{2,61}[a-z0-9]$", var.catalog.database)) || var.catalog.database == "(default)"
    ) && can(regex("^[1-9][0-9]{0,17}$", var.catalog.max_query_bytes)) && var.catalog.min_group_size >= 0
    error_message = "Specify a valid catalog dataset, project, named Firestore database and positive query cap."
  }
}

variable "application" {
  description = "Dedicated API and worker identities. Optional workload deployment only accepts an immutable image and a prepopulated Secret Manager version."
  type = object({
    project           = string
    region            = string
    api_account       = string
    worker_account    = string
    image             = optional(string)
    gateway           = optional(string)
    iap               = optional(bool, false)
    build_bucket      = optional(string)
    iap_members       = optional(set(string), [])
    auth_secret       = optional(string)
    auth_version      = optional(string)
    healthpipe_root   = optional(string, "/opt/healthpipe")
    runtimes          = optional(map(string), {})
    git_secrets       = optional(map(object({ secret = string, version = string })), {})
    connector         = optional(string)
    encryption_key    = optional(string)
    registry_pull     = optional(bool, true)
    worker_count      = optional(number, 1)
    api_max_instances = optional(number, 3)
    backlog_seconds   = optional(number)
  })
  validation {
    condition = var.application.api_account != var.application.worker_account && var.application.worker_count >= 1 && var.application.api_max_instances >= 1 && (
      var.application.image == null || (
        can(regex("^[-a-z0-9.]+/[-a-zA-Z0-9_./]+@sha256:[a-f0-9]{64}$", var.application.image)) &&
        (var.application.iap ? var.application.gateway == null : can(regex("^serviceAccount:[^@]+@[^@]+\\.iam\\.gserviceaccount\\.com$", var.application.gateway))) &&
        can(regex("^[A-Za-z0-9_-]+$", var.application.auth_secret)) && can(regex("^[1-9][0-9]*$", var.application.auth_version))
      )
    )
    error_message = "Separate API and worker accounts are required. To deploy, specify a digest-pinned image, IAP or a private gateway service-account principal, and a numeric auth secret version."
  }
  validation {
    condition     = var.application.build_bucket == null || can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.application.build_bucket))
    error_message = "Use a unique Cloud Build source bucket name for this installation."
  }
  validation {
    condition = (var.application.iap || length(var.application.iap_members) == 0) && alltrue([
      for member in var.application.iap_members : can(regex("^(user|group):[^@ ]+@[^@ ]+$", member))
    ])
    error_message = "Only named user and group principals can receive IAP access. Enable application.iap first."
  }
  validation {
    condition = var.application.backlog_seconds == null ? true : (
      floor(var.application.backlog_seconds) == var.application.backlog_seconds &&
      var.application.backlog_seconds >= 30 && var.application.backlog_seconds <= 86400
    )
    error_message = "Set backlog_seconds to a whole number between 30 and 86400, or omit it for the worker default of 300."
  }
  validation {
    condition = alltrue([for alias, ref in var.application.git_secrets :
      can(regex("^[a-z][a-z0-9-]{0,40}$", alias)) && can(regex("^[A-Za-z0-9_-]+$", ref.secret)) && can(regex("^[1-9][0-9]*$", ref.version))
      ]) && alltrue([for key, path in var.application.runtimes :
      can(regex("^https://[A-Za-z0-9.-]+/[A-Za-z0-9_./-]+@[0-9a-f]{40}$", key)) && startswith(path, "/") && !strcontains(path, "..")
    ])
    error_message = "Use secret aliases, numeric secret versions and approved repository@commit runtime paths."
  }
}

variable "registry" {
  description = "Docker and KFP registries. The reference adapter may also use a pinned GCS template or build from source."
  type = object({
    project   = string
    region    = string
    images    = string
    templates = string
    kms_key   = optional(string)
  })
}

variable "routes" {
  description = "One security boundary per route. Multiple models in one environment can share a route. A dedicated route can have a different execution project, storage owner or both."
  type = map(object({
    environment                  = string
    project                      = string
    region                       = string
    runner                       = string
    evaluator                    = string
    submitter                    = string
    runner_project               = optional(string)
    evaluator_project            = optional(string)
    submitter_project            = optional(string)
    artifact_project             = string
    artifact_bucket              = string
    data_project                 = string
    data_bucket                  = string
    data_prefix                  = optional(string, "approved")
    artifact_prefix              = optional(string, "archives")
    config_prefix                = optional(string, "config")
    pipeline_prefix              = optional(string, "pipelines")
    evaluation_prefix            = optional(string, "evaluations")
    create_synthetic_data_bucket = optional(bool, false)
    manage_publisher_reader_iam  = optional(bool, false)
    create_metadata_store        = optional(bool, false)
    bucket_key                   = optional(string)
    data_bucket_key              = optional(string)
    network                      = optional(string)
    encryption_key               = optional(string)
    cost_center                  = string
    concurrency                  = optional(number, 2)
    retention_days               = optional(number, 30)
  }))
  validation {
    condition = length(var.routes) > 0 && alltrue([for route in values(var.routes) :
      route.concurrency >= 1 && route.concurrency <= 100 && route.retention_days >= 7 && route.retention_days <= 90 &&
      length(distinct([route.runner, route.evaluator, route.submitter])) == 3 &&
      alltrue([for id in [route.runner, route.evaluator, route.submitter] : can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", id))]) &&
      alltrue([for prefix in [route.data_prefix, route.artifact_prefix, route.config_prefix, route.pipeline_prefix, route.evaluation_prefix] :
      can(regex("^[a-zA-Z0-9_-]+(/[a-zA-Z0-9_-]+)*$", prefix))]) &&
      length(distinct([route.artifact_prefix, route.config_prefix, route.pipeline_prefix, route.evaluation_prefix])) == 4 &&
      alltrue([for prefix in [route.artifact_prefix, route.config_prefix, route.evaluation_prefix] :
        !startswith(prefix, "${route.pipeline_prefix}/") && !startswith(route.pipeline_prefix, "${prefix}/")
      ]) &&
      alltrue([for bucket in [route.data_bucket, route.artifact_bucket] : can(regex("^[a-z0-9][a-z0-9.-]+[a-z0-9]$", bucket))])
    ])
    error_message = "Use separate identities, distinct safe output paths, a bounded concurrency limit and 7–90 days of soft-delete retention."
  }
  validation {
    condition = alltrue(flatten([for a, route in var.routes : [for b, other in var.routes :
      route.data_bucket != route.artifact_bucket &&
      route.data_bucket != other.artifact_bucket &&
      (a == b || (route.artifact_bucket != other.artifact_bucket && route.data_bucket != other.data_bucket)) &&
      (route.project != other.project || route.region != other.region || (route.concurrency == other.concurrency && route.create_metadata_store == other.create_metadata_store))
    ]]))
    error_message = "Routes require independent bucket IAM boundaries and identities. Routes sharing a project and region must agree on quota and default metadata-store ownership."
  }
}

variable "environments" {
  type = map(object({
    name            = string
    route           = string
    destinations    = list(string)
    budget          = number
    cpu             = optional(number, 2)
    memory          = optional(number, 8)
    timeout_seconds = optional(number, 1800)
    retries         = optional(number, 3)
  }))
  validation {
    condition = alltrue([for key, env in var.environments :
      try(var.routes[env.route].environment == key, false) &&
      alltrue([for dest in env.destinations : dest != key && contains(keys(var.environments), dest)]) &&
      env.budget >= 1 && env.cpu >= 1 && env.memory >= 1 && env.timeout_seconds >= 30
    ]) && alltrue([for r in values(var.routes) : contains(keys(var.environments), r.environment)])
    error_message = "Every route needs an environment. Choose a matching default route, positive limits and valid destinations."
  }
}

variable "registration_file" {
  description = "Path relative to this root to a reviewed JSON model, publication, pipeline and policy inventory. It can be empty before publications exist."
  type        = string
  default     = null
}

variable "synthetic_publisher" {
  description = "Optional publisher principal for test-owned input buckets only."
  type        = string
  default     = null
  validation {
    condition     = var.synthetic_publisher == null || can(regex("^serviceAccount:[^@]+@[^@]+\\.iam\\.gserviceaccount\\.com$", var.synthetic_publisher))
    error_message = "Use a test publisher service-account principal."
  }
}

variable "manage_vertex_agent_grants" {
  type        = bool
  description = "Manage the Vertex service agent project role only when the execution project has no existing grant."
  default     = true
}

variable "create_test_publisher" {
  type        = bool
  description = "Create a dedicated identity for the GCP synthetic publication job."
  default     = false
  validation {
    condition     = !var.create_test_publisher || (var.mode == "provision" && var.synthetic_publisher == null && anytrue([for route in values(var.routes) : route.create_synthetic_data_bucket]))
    error_message = "Choose either an existing synthetic publisher or create a dedicated identity in provision mode with a synthetic bucket."
  }
}

variable "monthly_reports" {
  description = "Optional synthetic Dev encounter reports. Each digest and generation names one read-only aggregate report. Report pins never select training inputs."
  type = map(object({
    route      = string
    models     = set(string)
    through    = string
    generation = string
    sha256     = string
  }))
  default = {}
  validation {
    condition = sum(concat([0], [for report in values(var.monthly_reports) : length(report.models)])) <= 64 && alltrue([
      for id, report in var.monthly_reports : (
        can(regex("^[a-z][a-z0-9-]{0,61}$", id)) &&
        try(var.routes[report.route].environment == "dev" && var.routes[report.route].create_synthetic_data_bucket, false) &&
        can(regex("^[0-9]{4}-(0[1-9]|1[0-2])$", report.through)) &&
        can(regex("^[1-9][0-9]{0,19}$", report.generation)) &&
        can(regex("^[a-f0-9]{64}$", report.sha256)) &&
        length(report.models) > 0 && alltrue([for model in report.models : can(regex("^[a-z][a-z0-9-]{0,61}$", model))])
      )
    ])
    error_message = "Monthly reports require a synthetic Dev route, a positive generation string, a valid month, a SHA-256 and up to 64 explicit model grants."
  }
}
