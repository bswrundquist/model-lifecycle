import type { Binding, Dataset, Model, Pipeline, Policy, Rule, Settings, State } from '../corporate'
import { allowed } from './lifecycle'
import type { Scope } from './navigation'

export function writableDestinations(state: State, scope: Scope = {}) {
  const options: { model: Model; environment: string; binding?: Binding }[] = []
  for (const model of state.models) {
    if (scope.model && scope.model !== model.id) continue
    for (const profile of state.profiles) {
      if (scope.environment && scope.environment !== profile.id) continue
      const environment = profile.id
      if (!allowed(state, 'administrator', { model: model.id, environment })) continue
      options.push({
        model,
        environment,
        binding: state.bindings.find((b) => b.model === model.id && b.environment === environment),
      })
    }
  }
  return options
}

export function matchesPublication(pipeline: Pipeline, dataset: Dataset) {
  return (
    pipeline.task === dataset.task &&
    pipeline.split === dataset.split &&
    (pipeline.adapter !== 'legacy-v1' || (pipeline.task === 'binary' && pipeline.split === 'patient_time'))
  )
}

export function bindingChoices(state: State, model: Model, environment: string, selected?: string) {
  const datasets = state.datasets.filter(
    (d) =>
      d.model === model.id &&
      d.environment === environment &&
      d.task === model.task &&
      d.target === model.target,
  )
  const dataset = datasets.find((d) => d.id === selected)
  const pipelines = dataset ? state.pipelines.filter((p) => matchesPublication(p, dataset)) : []
  return { datasets, dataset, pipelines }
}

// Quality must be entered explicitly. No new binding can be applied with
// this incomplete draft, even if a later step bypasses native form validation.
export function draftPolicy(task: Model['task']): Policy {
  return {
    ...metricRule(task === 'binary' ? 'roc_auc' : task === 'multiclass' ? 'f1_macro' : 'rmse'),
    relative: false,
    margin: 0,
    minRows: 1,
    requireCard: true,
    guardrails: [],
    approvals: [],
    approverRole: 'approver',
    separateDuties: true,
  }
}

// A threshold belongs to one metric and unit. Changing the metric always
// requires an explicit new value and leaves the direction editable.
export function metricRule(metric: string): Rule {
  const minimize = [
    'log_loss',
    'brier_score',
    'expected_cost',
    'expected_calibration_error',
    'alert_rate',
    'rmse',
    'mae',
    'mse',
    'rmsle',
    'mape_percent',
    'median_absolute_error',
    'interval_mean_width',
    'absolute_error_p90',
    'absolute_error_p95',
    'absolute_error_p99',
  ]
  return { metric, direction: minimize.includes(metric) ? 'minimize' : 'maximize', quality: Number.NaN }
}

export function policyIssue(policy: Policy, legacy = false) {
  if (legacy && policy.requireCard)
    return 'Legacy training has no model card. Choose a compatible pipeline or remove the card requirement.'
  const metrics = [policy.metric, ...policy.guardrails.map((g) => g.metric)]
  if (legacy && metrics.some((m) => m !== 'roc_auc'))
    return 'Legacy training only supports ROC AUC. Update the metric or remove incompatible guardrails.'
  return ''
}

export const controls = [
  ['budget', 'Trial budget', 1, 10000],
  ['timeoutSeconds', 'Deadline (seconds)', 30, 86400],
  ['cpu', 'Training CPU', 1, 96],
  ['memory', 'Memory (GiB)', 1, 624],
  ['retries', 'Retry limit', 0, 10],
] as const
export function updateOverride(
  settings: Partial<Settings>,
  field: (typeof controls)[number][0],
  raw: string,
) {
  const result = { ...settings }
  if (raw === '') delete result[field]
  else result[field] = Number(raw)
  return result
}
