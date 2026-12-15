# A separate, keyless IAP client per operator. No access to data, secrets,
# execution identities or the operational store. The API also checks the user.
variable "desktop_clients" {
  description = "Dedicated IAP client account IDs mapped to individual Google users."
  type        = map(string)
  default     = {}
  validation {
    condition = alltrue([
      for id, user in var.desktop_clients :
      can(regex("^lifecycle-desktop-[a-z0-9-]{1,12}$", id)) &&
      can(regex("^user:[^@ ]+@[^@ ]+$", user)) &&
      var.application.iap && contains(var.application.iap_members, user)
    ])
    error_message = "Each desktop client needs a named IAP user on the same deployment."
  }
}

resource "google_service_account" "desktop" {
  for_each     = local.deploy ? var.desktop_clients : {}
  project      = var.application.project
  account_id   = each.key
  display_name = "Model Lifecycle desktop IAP client"
}

resource "google_service_account_iam_member" "desktop" {
  for_each           = google_service_account.desktop
  service_account_id = each.value.name
  role               = "roles/iam.serviceAccountOpenIdTokenCreator"
  member             = var.desktop_clients[each.key]
}

resource "google_iap_web_cloud_run_service_iam_member" "desktop" {
  for_each               = google_service_account.desktop
  project                = var.application.project
  location               = var.application.region
  cloud_run_service_name = google_cloud_run_v2_service.api[0].name
  role                   = "roles/iap.httpsResourceAccessor"
  member                 = "serviceAccount:${each.value.email}"
}
