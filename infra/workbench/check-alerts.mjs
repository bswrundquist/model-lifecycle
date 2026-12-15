import assert from 'node:assert/strict'
import { WorkerMonitor } from '../../server/workbench/monitor.ts'

export async function checkAlerts(plan, changes) {
  assert.equal(
    changes.filter((r) => r.type === 'google_monitoring_alert_policy').length,
    0,
    'no implicit notification destinations',
  )
  const monitoredAttach = plan('monitored-attach')
  const monitored = plan('monitored-provision')
  const plannedAlerts = monitored.planned_values.outputs.verification_plan.value.monitoring
  assert.equal(monitoredAttach.resource_changes?.length ?? 0, 0)
  assert.deepEqual(monitoredAttach.planned_values.outputs.verification_plan.value.monitoring, plannedAlerts)
  const added = monitored.resource_changes.filter((row) => row.type === 'google_monitoring_alert_policy')
  assert.equal(added.length, 6)
  const signals = {
    coordination: ['coordination', 'failed'],
    projection: ['projection', 'failed'],
    backlog: ['projection', 'backlog'],
    quarantine: ['projection', 'quarantined'],
  }
  for (const {
    change: { after: alert },
  } of added) {
    const key = alert.user_labels.signal
    const expected = plannedAlerts[key]
    const database = key === 'firestore_errors'
    assert.equal(alert.project, database ? 'example-wb-authority' : 'example-wb-central')
    assert.deepEqual(alert.notification_channels, [
      `projects/${alert.project}/notificationChannels/${database ? '202' : '101'}`,
    ])
    assert.equal(alert.enabled, true)
    assert.equal(alert.conditions.length, 1)
    assert.equal(alert.alert_strategy[0].auto_close, '1800s')
    const condition = alert.conditions[0]
    assert.match(expected.filter, /resource.labels.location = "us-central1"/)
    if (!database) assert.match(expected.filter, /resource.labels.worker_pool_name = "synthetic-wb-worker"/)
    if (key in signals) {
      assert.equal(condition.condition_matched_log[0].filter, expected.filter)
      assert.equal(alert.alert_strategy[0].notification_rate_limit[0].period, '300s')
      assert.match(expected.filter, /severity >= ERROR/)
      assert.ok(expected.filter.includes(`jsonPayload.operation = "${signals[key][0]}"`))
      assert.ok(expected.filter.includes(`jsonPayload.status = "${signals[key][1]}"`))
      if (key === 'backlog') assert.match(alert.documentation[0].content, /420 seconds/)
      continue
    }
    const metric = condition.condition_threshold[0]
    assert.equal(metric.filter, expected.filter)
    assert.equal(metric.threshold_value, database ? 8 : 1)
    assert.equal(metric.comparison, database ? 'COMPARISON_GT' : 'COMPARISON_LT')
    assert.equal(metric.aggregations[0].alignment_period, database ? '300s' : '60s')
    assert.equal(metric.aggregations[0].cross_series_reducer, 'REDUCE_SUM')
    if (database) {
      assert.match(metric.filter, /resource.labels.database_id = "synthetic-lifecycle"/)
      assert.match(metric.filter, /firestore.googleapis.com\/api\/request_count/)
      assert.match(metric.filter, /response_code.*resource_exhausted/)
    } else {
      assert.equal(metric.duration, '300s')
      assert.equal(metric.evaluation_missing_data, 'EVALUATION_MISSING_DATA_ACTIVE')
      assert.match(metric.filter, /completed_probe_count.*is_healthy = true/)
    }
  }
  const monitoredChanges = monitored.resource_changes
  assert.ok(monitoredChanges.every((row) => row.change.actions.join() === 'create'))
  assert.equal(
    monitoredChanges.filter((r) => r.type.includes('_iam_')).length,
    changes.filter((r) => r.type.includes('_iam_')).length,
  )
  assert.equal(monitoredChanges.filter((r) => r.type === 'google_monitoring_notification_channel').length, 0)
  const deployedWorker = monitoredChanges.find((r) => r.type === 'google_cloud_run_v2_worker_pool').change
    .after
  const backlog = deployedWorker.template[0].containers[0].env.find(
    (v) => v.name === 'WB_BACKLOG_SECONDS',
  ).value
  assert.equal(backlog, '420')
  const protectedAuthority = monitoredChanges.find((r) => r.type === 'google_firestore_database').change.after
  assert.equal(protectedAuthority.point_in_time_recovery_enablement, 'POINT_IN_TIME_RECOVERY_ENABLED')
  assert.equal(protectedAuthority.delete_protection_state, 'DELETE_PROTECTION_ENABLED')

  // Use real worker diagnostics against synthetic operational state. A change
  // to an event name or severity must fail before a policy silently stops matching.
  const events = []
  const now = Date.UTC(2026, 0, 1)
  const monitor = new WorkerMonitor(
    backlog,
    () => now,
    (event) => events.push(event),
  )
  const failure = () => Promise.reject(new Error('synthetic trigger'))
  await monitor.observe('scheduler', failure)
  await monitor.observe('projector', failure)
  await monitor.check({
    diagnostics: async () => ({
      pending: 2,
      oldestPendingAt: new Date(now - 421000).toISOString(),
      quarantined: 1,
    }),
  })
  await monitor.observe('projector', async () => undefined)
  const matches = (event) =>
    added
      .filter(({ change: { after } }) => {
        const filter = after.conditions[0].condition_matched_log?.[0]?.filter
        return (
          filter &&
          event.severity === 'ERROR' &&
          filter.includes('severity >= ERROR') &&
          filter.includes('jsonPayload.operation = ' + JSON.stringify(event.operation)) &&
          filter.includes('jsonPayload.status = ' + JSON.stringify(event.status))
        )
      })
      .map(({ change: { after } }) => after.user_labels.signal)
  assert.deepEqual(events.map(matches), [['coordination'], ['projection'], ['backlog'], ['quarantine'], []])
  assert.equal(events.at(-1).status, 'recovered')
  return {
    attachChanges: 0,
    provisionOnlyCreates: monitoredChanges.length,
    workerSignalRouting: 'passed',
    logPolicies: 4,
    metricPolicies: 2,
    rejected: ['wrong channel project', 'zero Firestore threshold', '29-second backlog threshold'],
    liveDelivery: 'not checked',
  }
}
