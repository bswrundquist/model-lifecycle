import type { Json, Run, Task } from './corporate'

// Only a matching historical receipt can support the per-cutoff count table.
// A primary score from a fresh evaluation is insufficient evidence for it.
export function frozenComparator(run: Run, history: Run[], kind: 'champion' | 'previous') {
  const comparison = run.decision?.comparisons.find((row) => row.kind === kind)
  const candidate = run.receipt
  if (
    !candidate ||
    !comparison?.comparable ||
    !comparison.baselineId ||
    comparison.reevaluated ||
    candidate.basis.id !== comparison.basisId ||
    candidate.basis.rows !== candidate.metrics.sample_count
  )
    return
  const other = history.find(
    (row) =>
      row.id === comparison.baselineId &&
      row.id !== run.id &&
      row.model === run.model &&
      row.environment === run.environment,
  )
  const baseline = other?.receipt
  if (
    !other ||
    !baseline ||
    other.ingestion !== 'verified' ||
    baseline.runId !== other.id ||
    baseline.basis.id !== candidate.basis.id ||
    baseline.basis.rows !== candidate.basis.rows ||
    baseline.metrics.sample_count !== candidate.basis.rows ||
    baseline.metrics[run.decision!.policy.metric] !== comparison.baseline ||
    other.resolved.model.task !== run.resolved.model.task
  )
    return
  const keys =
    run.resolved.model.task === 'binary'
      ? ['threshold', 'alert_count', 'fp', 'fn']
      : ['min_confidence', 'accepted_count', 'review_count']
  if (keys.every((key) => Number.isFinite(baseline.metrics[key]) && Number.isFinite(candidate.metrics[key])))
    return { run: other, metrics: baseline.metrics }
}

// These are the exact policies in healthpipe.config.Thresholds. Each control
// replaces the whole operating rule, never stale parameters of a previous rule.
export const simplePolicies = [
  'best_f2',
  'best_f1',
  'best_balanced_accuracy',
  'best_mcc',
  'best_accuracy',
  'best_precision',
  'best_recall',
  'default_0_5',
] as const
export type OperatingRule =
  | { deployment: (typeof simplePolicies)[number] }
  | { deployment: 'fixed'; fixed: number }
  | { deployment: 'best_f_beta'; beta: number }
  | { deployment: 'min_cost'; fp_cost: number; fn_cost: number }
  | { deployment: 'recall_at_min_precision'; min_precision: number }
  | { deployment: 'precision_at_min_recall'; min_recall: number }
  | { deployment: 'recall_at_max_alert_rate'; max_alert_rate: number }
  | { min_confidence: number }

export const policyTitles = {
  best_f2: 'Maximize F2',
  best_f1: 'Maximize F1',
  best_f_beta: 'Maximize Fβ',
  best_accuracy: 'Maximize accuracy',
  best_balanced_accuracy: 'Maximize balanced accuracy',
  best_mcc: 'Maximize Matthews correlation',
  best_precision: 'Maximize precision',
  best_recall: 'Maximize recall',
  min_cost: 'Minimize error cost',
  recall_at_min_precision: 'Maximize recall with a precision floor',
  precision_at_min_recall: 'Maximize precision with a recall floor',
  recall_at_max_alert_rate: 'Maximize recall with an alert limit',
  default_0_5: 'Use 0.5',
  fixed: 'Fixed threshold',
} as const
export type RuleName = keyof typeof policyTitles

export const adjustableNames = [
  'recall_at_max_alert_rate',
  'recall_at_min_precision',
  'precision_at_min_recall',
  'min_cost',
  'best_f_beta',
] as const
export type AdjustableRule = Extract<OperatingRule, { deployment: (typeof adjustableNames)[number] }>

type DevelopmentResult = { name: string; cutoff: number | null; selected: boolean; metrics: object | null }
export const optionKey = (o: DevelopmentResult) => (o.name === 'argmax' ? 'confidence-' + o.cutoff : o.name)

// An infeasible preview cannot substitute the original policy in a new draft.
export function selectedResult<T extends DevelopmentResult>(options: T[], key: string) {
  return options.find((o) => (key ? optionKey(o) === key : o.selected) && o.cutoff != null && o.metrics)
}

// The link carries the requested constraint. The selected numeric cutoff is
// specific to this fit and must never silently replace an automatic rule.
export function encodeConstraint(rule: AdjustableRule) {
  switch (rule.deployment) {
    case 'best_f_beta':
      return String(rule.beta)
    case 'min_cost':
      return [rule.fp_cost, rule.fn_cost].join(',')
    case 'recall_at_min_precision':
      return String(rule.min_precision)
    case 'precision_at_min_recall':
      return String(rule.min_recall)
    case 'recall_at_max_alert_rate':
      return String(rule.max_alert_rate)
  }
}

export function decodeConstraint(deployment: string, value: string): AdjustableRule | undefined {
  const parts = value.split(',')
  if (
    parts.length !== (deployment === 'min_cost' ? 2 : 1) ||
    parts.some((n) => !/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(n) || !Number.isFinite(Number(n)))
  )
    return
  const [n, other] = parts.map(Number)
  switch (deployment) {
    case 'min_cost':
      return n <= 1e12 && other <= 1e12 && n + other > 0
        ? { deployment, fp_cost: n, fn_cost: other }
        : undefined
    case 'best_f_beta':
      return n > 0 ? { deployment, beta: n } : undefined
    case 'recall_at_max_alert_rate':
      return n <= 1 ? { deployment, max_alert_rate: n } : undefined
    case 'recall_at_min_precision':
      return n <= 1 ? { deployment, min_precision: n } : undefined
    case 'precision_at_min_recall':
      return n <= 1 ? { deployment, min_recall: n } : undefined
  }
}

export function declaredRule(task: Task, config: Json): OperatingRule | undefined {
  const t = config.thresholds as Json | undefined
  if (!t || task === 'regression') return
  if (task === 'multiclass') {
    if (typeof t.min_confidence === 'number') return { min_confidence: t.min_confidence }
    return
  }
  const deployment = t.deployment as RuleName
  if (!Object.hasOwn(policyTitles, deployment)) return
  switch (deployment) {
    case 'fixed':
      return { deployment, fixed: Number(t.fixed) }
    case 'best_f_beta':
      return { deployment, beta: Number(t.beta) }
    case 'min_cost':
      return { deployment, fp_cost: Number(t.fp_cost), fn_cost: Number(t.fn_cost) }
    case 'recall_at_min_precision':
      return { deployment, min_precision: Number(t.min_precision) }
    case 'precision_at_min_recall':
      return { deployment, min_recall: Number(t.min_recall) }
    case 'recall_at_max_alert_rate':
      return { deployment, max_alert_rate: Number(t.max_alert_rate) }
    default:
      return { deployment }
  }
}

export function describeRule(rule?: OperatingRule): string {
  if (!rule) return 'Pipeline default'
  if ('min_confidence' in rule) return 'Review below ' + rule.min_confidence + ' confidence'
  const title = policyTitles[rule.deployment]
  switch (rule.deployment) {
    case 'fixed':
      return 'Positive at or above ' + rule.fixed
    case 'best_f_beta':
      return title + ' · β = ' + rule.beta
    case 'min_cost':
      return title + ' · FP ' + rule.fp_cost + ' · FN ' + rule.fn_cost
    case 'recall_at_min_precision':
      return title + ' of ' + rule.min_precision
    case 'precision_at_min_recall':
      return title + ' of ' + rule.min_recall
    case 'recall_at_max_alert_rate':
      return title + ' of ' + rule.max_alert_rate
    default:
      return title
  }
}
