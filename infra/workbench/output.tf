locals {
  store = {
    kind               = "cloud"
    project            = var.catalog.coordination_project
    database           = var.catalog.database
    catalogProject     = var.catalog.project
    dataset            = var.catalog.dataset
    location           = var.catalog.location
    queryProject       = var.catalog.query_project
    maximumBytesBilled = var.catalog.max_query_bytes
    metadata           = { minGroupSize = var.catalog.min_group_size, allowFreeText = var.catalog.allow_free_text }
  }
  resources = { for key, r in var.routes : key => merge({
    environment     = r.environment
    project         = r.project
    region          = r.region
    runner          = local.accounts["${key}/runner"].email
    evaluator       = local.accounts["${key}/evaluator"].email
    submitter       = local.accounts["${key}/submitter"].email
    artifactProject = r.artifact_project
    artifactRoot    = "gs://${r.artifact_bucket}/${r.artifact_prefix}"
    pipelineRoot    = "gs://${r.artifact_bucket}/${r.pipeline_prefix}"
    configRoot      = "gs://${r.artifact_bucket}/${r.config_prefix}"
    evaluationRoot  = "gs://${r.artifact_bucket}/${r.evaluation_prefix}"
    dataProject     = r.data_project
    dataRoot        = "gs://${r.data_bucket}/${r.data_prefix}"
    metadataStore   = "projects/${r.project}/locations/${r.region}/metadataStores/default"
    }, r.network == null ? {} : { network = r.network }, r.encryption_key == null ? {} : { encryptionKey = r.encryption_key })
  }
  route_settings = { for key, r in var.routes : key => merge(
    { for name, value in local.resources[key] : name => value if !contains(["dataRoot", "dataProject", "environment"], name) },
    { costCenter = r.cost_center, concurrency = r.concurrency }
  ) }
  profiles = [
    for key, env in var.environments : {
      id = key, revision = 0, name = env.name, destinations = env.destinations
      settings = merge(local.route_settings[env.route], {
        budget         = env.budget, cpu = env.cpu, memory = env.memory,
        timeoutSeconds = env.timeout_seconds, retries = env.retries, featureSet = "all"
      })
    }
  ]
  registration = jsondecode(var.registration_file != null ? file("${path.module}/${var.registration_file}") : "{\"models\":[],\"datasets\":[],\"pipelines\":[],\"bindings\":[]}")
  publications = { for dataset in local.registration.datasets : dataset.id => dataset }
  bindings = [
    for binding in local.registration.bindings : {
      id             = "${binding.model}--${var.routes[binding.route].environment}"
      model          = binding.model
      environment    = var.routes[binding.route].environment
      profile        = var.routes[binding.route].environment
      revision       = 0
      dataset        = binding.dataset
      pipeline       = binding.pipeline
      policy         = binding.policy
      allowOverrides = binding.allowOverrides
      settings = merge({
        for k, v in local.route_settings[binding.route] : k => v
        if binding.route != var.environments[var.routes[binding.route].environment].route
      }, try(binding.settings, {}))
    }
  ]
  configuration = {
    models    = local.registration.models
    profiles  = local.profiles
    pipelines = local.registration.pipelines
    datasets  = local.registration.datasets
    bindings  = local.bindings
  }
  deployment_policy = {
    allowedTemplates = distinct(compact([for p in local.registration.pipelines : try(p.templateSha256, null)]))
    secrets          = { for alias, ref in var.application.git_secrets : alias => "/etc/git-credentials/${alias}/credential.json" }
    resources        = values(local.resources)
    allowedImages    = distinct(flatten([for p in local.registration.pipelines : compact([try(p.trainImage, null), try(p.renderImage, null)])]))
  }
}

output "configuration" {
  value       = local.configuration
  description = "Initial Configuration import. For existing records use the app's revision-aware preview."
  precondition {
    condition = alltrue([for b in local.registration.bindings : try(
      local.publications[b.dataset].model == b.model &&
      local.publications[b.dataset].environment == var.routes[b.route].environment &&
      local.publications[b.dataset].dataProject == var.routes[b.route].data_project &&
      startswith(local.publications[b.dataset].inputManifest, "${local.resources[b.route].dataRoot}/") &&
      can(regex("#[0-9]+$", local.publications[b.dataset].inputManifest)) &&
      contains([for m in local.registration.models : m.id], b.model) &&
      contains([for p in local.registration.pipelines : p.id], b.pipeline) &&
    alltrue([for k in keys(try(b.settings, {})) : contains(["budget", "cpu", "memory", "timeoutSeconds", "featureSet", "retries"], k)]), false)])
    error_message = "Check model, pipeline and publication ownership, pinned destination manifest and allowed controls."
  }
  precondition {
    condition     = length(distinct([for b in local.bindings : b.id])) == length(local.bindings)
    error_message = "Each model and environment pair needs exactly one binding."
  }
  precondition {
    condition     = length(distinct([for a in values(local.accounts) : a.email])) == length(local.accounts)
    error_message = "Keep API and coordinator identities distinct from the runtime identities."
  }
  precondition {
    condition = alltrue([for r in values(var.routes) :
      (var.routes[var.environments[r.environment].route].network == null || r.network != null) &&
      (var.routes[var.environments[r.environment].route].encryption_key == null || r.encryption_key != null)
    ])
    error_message = "A dedicated route must explicitly resolve any network or encryption key inherited from its shared environment."
  }
}

output "store" {
  value       = local.store
  description = "Serialize this JSON into WB_STORE."
}

output "deployment_policy" {
  value       = local.deployment_policy
  description = "Merge this reviewed resource and image allowlist with the external identity policy."
}

output "verification_plan" {
  value = {
    encryptionKeys = distinct(compact(concat(
      [var.registry.kms_key, var.catalog.bigquery_key, var.catalog.firestore_key, var.application.encryption_key],
      flatten([for route in values(var.routes) : [route.bucket_key, route.data_bucket_key, route.encryption_key]])
    )))
    bindings            = [for b in local.registration.bindings : { route = b.route, pipeline = b.pipeline, dataset = b.dataset }]
    store               = local.store
    accounts            = local.accounts
    resources           = local.resources
    registry            = var.registry
    publications        = local.configuration.datasets
    templates           = local.configuration.pipelines
    databaseRegion      = var.catalog.database_region
    monitoring          = local.alerts
    terraformReferences = local.inspect ? "verified on successful apply" : "not checked"
  }
  description = "Inputs for the read-only IAM and pin checks."
}

output "api_url" {
  value       = try(google_cloud_run_v2_service.api[0].uri, null)
  description = "Private Cloud Run service. A trusted gateway must authenticate and pass signed assertions."
}
