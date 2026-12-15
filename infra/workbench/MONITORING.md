# Operational alerts

The worker reports coordination and catalog failures without requiring a browser. Cloud Monitoring policies are optional. Each group is enabled by supplying existing channel resource names in [operational_alerts](examples/monitoring.tfvars.example). An empty group installs no policies. Terraform never creates notification channels or needs their delivery credentials.

## Configure the installation

1. Ask the owning teams for enabled, verified [Monitoring channels](https://docs.cloud.google.com/monitoring/support/notification-options). Use the full resource names in the format `projects/PROJECT_ID/notificationChannels/NUMBER`. The [limit is 16 per policy](https://docs.cloud.google.com/monitoring/quotas). Worker and Firestore channels can be the same when both resources share a project. Otherwise supply channels from their respective projects.
2. Copy the example block into the existing operator-owned `mode.tfvars`. Replace every placeholder. Use `worker_channels` for the application project and `firestore_channels` for `catalog.coordination_project`. In provision mode enable worker alerts with the application image. The Firestore group can be enabled earlier.
3. Set optional `application.backlog_seconds` to a whole number from 30 to 86400. Terraform passes this as `WB_BACKLOG_SECONDS` only to the worker. The default is 300. For an independently managed worker set the environment variable in its deployment and match the Terraform value. Changes to this setting require a worker restart.
4. Enable Monitoring in each selected project and Logging in the application project. In provision mode `enable_services = true` manages these API dependencies. Otherwise the project owners supply them. The deployment identity needs alert policy management in each selected project and Logging notification rule management in the worker project. Use scoped custom permissions or the [documented Monitoring AlertPolicy Editor and Logs Configuration Writer roles](https://docs.cloud.google.com/logging/docs/access-control#permissions-for-log-based-alerting-policies). Existing channels stay with their owner. Neither application identity receives monitoring administration rights.
5. Review the [normal installation plan](README.md#provision-an-isolated-installation). Provision mode creates the selected policies. Removing channel lists from a managed installation proposes removing the corresponding policies. Review any such change before applying it.

**Attach mode makes zero resource changes.** Set `existing_worker_pool` when the pool name differs from `NAME-worker`. The output `verification_plan.monitoring` contains the expected names, filters, severity, channels and metric settings for the existing owner. The owner can configure these in their own deployment. Each policy is enabled, uses one OR condition and has a 1,800-second auto-close interval. Each log policy has a 300-second minimum notification interval. No label extractors or raw log bodies are included in the configured notification templates.

## Interpret the policies

| Signal | Rule | Operator response |
| --- | --- | --- |
| Coordinator failure | `coordination / failed`, incident severity ERROR | Inspect scheduler access or the paused task. Reconcile the accepted job before requesting another run. |
| Catalog failure | `projection / failed`, ERROR | Check the projector or diagnostic source, Firestore access, destination schema and BigQuery writes. Keep the outbox intact. |
| Catalog delay | `projection / backlog`, WARNING | Check the oldest event age and pending count. Diagnose throughput before [bounded reconciliation](../../docs/catalog.md#recovery). |
| Quarantine | `projection / quarantined`, CRITICAL | Investigate identity, revision and digest conflicts. Retain both records for review. |
| Worker unavailable | No healthy probe for five minutes, CRITICAL | Check the pool, revision, secret mounts, startup and liveness. |
| Firestore errors | At least `firestore_errors_per_5m` selected errors in five minutes, ERROR | Break down the requests by response code and API method. Check contention, permissions, service health and quota. |

The first four policies match structured `jsonPayload.operation` and `jsonPayload.status` with Cloud Logging severity ERROR or higher. The scope includes project, region and worker pool. The [worker](../../server/workbench/monitor.ts) samples diagnostics about once a minute. It emits a backlog signal when `oldestPendingSeconds` **exceeds** the configured limit. Persistent failures and delay are throttled per source or task for five minutes. An INFO recovery log carries the original correlation when available. The immutable quarantine ledger emits a signal on a nonzero count at process startup and on count increases. A stable historical count does not generate recurring warnings within the same process.

[Log alerts](https://docs.cloud.google.com/logging/docs/alerting/log-based-alerts) require those logs to reach an included log bucket. Check project exclusions and routing. The minimum notification interval can group multiple events. Recovery logs help confirm restored operation. They do not explicitly close a log incident, and auto-close alone cannot prove recovery.

The worker policy sums [completed healthy probes](https://docs.cloud.google.com/monitoring/api/metrics_gcp_p_z#run) in one-minute intervals across revisions. Five minutes below one triggers an incident. Missing samples are treated as unhealthy once a time series exists. During first deployment confirm the pool actually emits probe data. A never-observed series cannot establish readiness. Probe data can take up to two minutes to appear.

The [Firestore API request metric](https://docs.cloud.google.com/monitoring/api/metrics_gcp_d_h#firestore) is scoped to the project, region and database ID. The policy sums five minutes of request deltas across methods. The default threshold is five errors. The [filter](monitoring.tf) includes aborted transactions, deadlines, access failures, unavailable or exhausted resources, internal errors, failed preconditions, unknown errors and data loss. A retried transaction can contribute even when the application later succeeds. Confirm the [response codes](https://docs.cloud.google.com/firestore/native/docs/understand-performance-monitoring) in the actual project before tuning the threshold. Samples can take up to four minutes to appear.

## Verify without sending a message

After refreshing the installation outputs in the correct state, an operator with `monitoring.alertPolicies.list` and `monitoring.notificationChannels.get` in the selected projects can run this read-only check.

```sh
umask 077
terraform -chdir=infra/workbench output -json verification_plan > infra/workbench/wb-verification.json
python3 infra/workbench/verify.py infra/workbench/wb-verification.json --monitoring-only
```

The check uses operator ADC. It reads only channel enablement and verification status, then checks [policy metadata](https://docs.cloud.google.com/monitoring/api/ref_v3/rest/v3/projects.alertPolicies/list) against the expected filters, thresholds, trigger, intervals and routing. It rejects missing, duplicate, invalid or disabled policies. Filter text must match exactly. The full operator verification also checks these policies when configured. The `--as-current` application identity checks skip operator-only lookups.

Inspect `verification_plan.monitoring` in a restricted workspace. Use its worker log filters in Logs Explorer and metric filters in Metrics Explorer to confirm regional scope and actual telemetry. Only an authorized exercise with approved recipients can establish end-to-end incident delivery. The verifier creates no events or test messages.

Run `bash infra/workbench/check.sh` for offline plan validation, synthetic worker signal matching and read-only verifier regression tests. The [recorded results](verification.json) separate those checks from live verification.
