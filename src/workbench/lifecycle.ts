import { metricNames } from '../workbenchMetrics'
import { activeLabel } from './execution'
import type { Binding, Decision, Overrides, Pipeline, Policy, Review, Role, Rule, Run, Settings, State, Task } from '../corporate'
import type { Scope } from './navigation'
import type { Tone } from './primitives'

export function allowed(state: State, role: Role, scope: Scope = {}) {
  return state.roles.some(grant => (grant.model === '*' || grant.model === scope.model)
    && (grant.environment === '*' || grant.environment === scope.environment)
    && (role === 'viewer' || grant.role === 'administrator' || grant.role === role))
}

export const tasks: Record<Task, string> = {
  binary: 'Binary classification', multiclass: 'Multiclass classification', regression: 'Regression',
}
export const scopeOf = ({model, environment}: Binding | Run) => ({ model, environment })
export const runLink = (run: Run) => ({ ...scopeOf(run), id: run.id })
export const labelFor = (state: State, environment: string) =>
  state.profiles.find(profile => profile.id === environment)?.name || environment

export const inScope = (record: Scope, { model, environment }: Scope) =>
  (!model || record.model === model) && (!environment || record.environment === environment)
export const latestFirst = (a: Run, b: Run) =>
  b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)
export const champion = (state: State, scope: Required<Scope>) =>
  state.champions.find(c => inScope(c, scope))
export const current = (state: State, run: Run) => champion(state, run)?.runId === run.id

/** Keys can arrive in different orders from the catalog and command projections. */
export function samePolicy(a: Policy, b: Policy) {
  const canonical = (value: Policy) => JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
  return canonical(a) === canonical(b)
}
export const missingRequiredCard = (run: Run) => !!run.receipt &&
  (run.decision?.policy ?? run.resolved.binding.policy).requireCard && run.card !== 'verified'

/** These are the revisions checked at launch. A promotion uses the source's
 * pinned pipeline, even when a newer connection is already registered. */
export function reviewChange(state: State, review: Review) {
  const r = review.resolved
  if (!r) return ''
  for (const [name, pin, records] of [
    ['Model', r.model, state.models], ['Profile', r.profile, state.profiles],
    ['Binding', r.binding, state.bindings], ['Dataset', r.dataset, state.datasets],
    ['Pipeline', r.pipeline, state.pipelines],
  ] as const) {
    if (name === 'Pipeline' && review.request.sourceRunId) continue
    const current = records.find(row => row.id === pin.id)
    if (!current) return name + ' ' + pin.id + ' is no longer available.'
    if (current.revision !== pin.revision)
      return name + ' ' + pin.id + ' changed from v' + pin.revision + ' to v' + current.revision + '.'
  }
  if (review.request.sourceRunId) {
    const source = state.runs.find(run => run.id === review.request.sourceRunId)
    if (!source?.accepted || source.ingestion !== 'verified') return 'The accepted source run is unavailable.'
    if (missingRequiredCard(source)) return 'The required source card needs verification.'
    if (!state.profiles.find(p => p.id === source.environment)?.destinations.includes(review.request.environment))
      return 'The promotion path is no longer enabled.'
  }
  return ''
}

export function settingsIssue(binding: Binding, pipeline: Pipeline, inherited: Partial<Settings>,
  overrides: Partial<Overrides>, source?: Run) {
  const forbidden = (Object.keys(overrides) as (keyof Overrides)[])
    .filter(key => overrides[key] !== undefined && !binding.allowOverrides.includes(key))
  if (forbidden.length) return 'The binding no longer permits these overrides · ' + forbidden.join(', ') + '.'
  if (pipeline.adapter === 'legacy-v1' && binding.policy.requireCard) return 'Legacy training produces no model card. This policy requires one.'
  if (pipeline.adapter === 'legacy-v1' && (overrides.operatingRule || inherited.operatingRule))
    return 'Choose Healthpipe for this operating rule or remove the rule in Resources & settings.'
  if (overrides.operatingRule && 'fp_cost' in overrides.operatingRule &&
    !overrides.operatingRule.fp_cost && !overrides.operatingRule.fn_cost) return 'At least one error cost must be positive.'
  return runtimeSettingsIssue(pipeline, {
    budget: overrides.budget ?? inherited.budget,
    featureSet: source?.resolved.settings.featureSet ?? overrides.featureSet ?? inherited.featureSet,
  })
}

export function runtimeSettingsIssue(pipeline: Pipeline, { budget, featureSet }: Partial<Settings>) {
  if (pipeline.adapter === 'legacy-v1' && (featureSet !== 'all' || budget !== 1))
    return 'Legacy training requires all approved features and a trial budget of 1.'
  if (pipeline.adapter === 'healthpipe-v1' && pipeline.entryPoint.startsWith('advanced_') && (budget ?? 0) < 3)
    return 'Advanced search needs at least 3 trials for its candidate families.'
  return ''
}

/** Keep the original decision available for inspection while a new one is
 * being measured. Never treat a previous successful gate as current. */
export function decisionState(state: State, run: Run) {
  const { accepted, decision, evaluation, pendingGate } = run
  const incumbent = champion(state, run)
  const live = state.bindings.find(b => b.id === run.resolved.binding.id)
  const stale = !accepted && !!decision && (incumbent?.revision ?? 0) !== decision.incumbentRevision
  const policyChanged = !!live && !samePolicy(decision?.policy ?? run.resolved.binding.policy, live.policy) && !run.handoff
  const superseded = !!accepted && (incumbent?.runId !== run.id || incumbent.revision !== accepted.revision)
  const measuring = run.ingestion === 'verified' && evaluation === 'waiting'
  const rendering = run.repairStatus === 'queued'
  const cardRequired = missingRequiredCard(run)
  const rejected = !pendingGate && run.approvals.findLast(a => a.context === decision?.hash)?.approved === false
  const unsuitable = pendingGate !== 'training' && (!decision?.eligible || evaluation !== 'eligible')
  const blocked = !live || stale || policyChanged || cardRequired || superseded || unsuitable || measuring || rendering || rejected
  const canReconcile = allowed(state, 'contributor', run) && !!run.receipt && run.ingestion === 'verified'
    && !measuring && !rendering && !!live && (evaluation === 'blocked' || !!decision)
    && !superseded && !run.handoff
  return { live, stale, policyChanged, superseded, measuring, rendering, cardRequired, unsuitable, rejected, blocked, canReconcile }
}

export function approvalStatus(run: Run) {
  if (run.pendingGate) return run.pendingGate + ' pending'
  const latest = run.approvals.findLast(a => a.context === (a.gate === 'training' ? run.resolved.hash : run.decision?.hash))
  if (latest) return (latest.approved ? 'Approved for ' : 'Rejected for ') + latest.gate
  if (run.approvals.length) return 'Historical only'
  const gates = (run.decision?.policy ?? run.resolved.binding.policy).approvals
  return gates.length ? 'None recorded' : 'Not required'
}

export const active = (r: Run) => r.repairStatus === 'queued' || ['queued', 'running', 'cancel requested'].includes(r.execution)
  || r.ingestion === 'pending' || (r.ingestion === 'verified' && r.evaluation === 'waiting')

// An existing fit is useful context, never a substitute for a new request.
export function relatedRetraining(state: State, source: Run, environment: string) {
  const attempts = state.runs.filter(r => r.model === source.model && r.environment === environment &&
    r.request.sourceRunId === source.id).sort(latestFirst)
  return attempts.find(r => active(r) || !!r.pendingGate) ?? attempts.find(r => current(state,r)) ?? attempts[0]
}
export const blocked = (r: Run) => r.execution === 'failed' || r.ingestion === 'failed'
  || r.evaluation === 'blocked' || missingRequiredCard(r)
export const openIssue = (runs: Run[], run: Run) => blocked(run) &&
  !runs.some(other => other.request.retryOf === run.id && other.execution !== 'cancelled')

export const waitingReview = (r: Run) => !!r.pendingGate
export const needsDecision = (r: Run) => !!r.decision?.eligible && r.evaluation === 'eligible'
  && r.repairStatus !== 'queued' && !missingRequiredCard(r) && !r.accepted && !r.pendingGate
  && r.approvals.findLast(a => a.gate === 'acceptance' && a.context === r.decision?.hash)?.approved !== false

export function summarize(run: Run): { label: string; tone: Tone } {
  if (run.handoff) return { label: 'Handoff created', tone: 'good' }
  if (run.repairStatus === 'queued') return { label: 'Rendering card', tone: 'info' }
  if (missingRequiredCard(run)) return { label: 'Card required', tone: 'warn' }
  if (run.evaluation === 'blocked') return { label: 'Comparison blocked', tone: 'warn' }
  if (run.ingestion === 'verified' && run.evaluation === 'waiting') return { label: 'Evaluation pending', tone: 'info' }
  if (run.pendingGate) return { label: 'Approval pending', tone: 'warn' }
  if (run.decision && run.approvals.findLast(a => a.context === run.decision?.hash)?.approved === false)
    return { label: run.accepted ? 'Handoff rejected' : 'Rejected', tone: 'bad' }
  if (run.accepted && run.evaluation === 'ineligible') return { label: 'Handoff blocked', tone: 'warn' }
  if (run.accepted) return { label: 'Accepted', tone: 'good' }
  if (run.execution === 'failed' || run.execution === 'rejected') return {
    label: run.execution === 'failed' ? 'Training failed' : 'Rejected', tone: 'bad',
  }
  if (run.execution === 'cancelled') return { label: 'Cancelled', tone: 'neutral' }
  if (run.execution === 'cancel requested') return { label: 'Cancel requested', tone: 'warn' }
  if (run.execution === 'running' || run.execution === 'queued') return {
    label: activeLabel(run), tone: 'info',
  }
  if (run.ingestion === 'failed') return { label: 'Verification failed', tone: 'bad' }
  if (run.ingestion !== 'verified') return { label: 'Artifacts pending', tone: 'warn' }
  return run.evaluation === 'eligible'
    ? { label: 'Eligible', tone: 'good' } : { label: 'Ineligible', tone: 'neutral' }
}

export const runFilters: Record<string, { label: string; matches: (run: Run) => boolean }> = {
  active: { label: 'Active', matches: active },
  approvals: { label: 'Awaiting approval', matches: waitingReview },
  eligible: { label: 'Awaiting acceptance', matches: needsDecision },
  blocked: { label: 'Needs attention', matches: blocked },
  failed: { label: 'Failed attempts', matches: r => r.execution === 'failed' },
  accepted: { label: 'Accepted', matches: r => !!r.accepted },
  ineligible: { label: 'Ineligible', matches: r => r.evaluation === 'ineligible' },
  cancelled: { label: 'Cancelled', matches: r => r.execution === 'cancelled' },
  handoff: { label: 'Handoff created', matches: r => !!r.handoff },
}

export const scoreFor = (run: Run) =>
  run.receipt?.metrics[(run.decision?.policy ?? run.resolved.binding.policy).metric]
export { metricNames }
export const metricName = (key: string) => metricNames[key]?.[0] ?? key.replaceAll('_', ' ')

// Healthpipe's inventory includes fixed comparators and untuned fits. Only
// Optuna records consume search.budget. Do not extrapolate a truncated preview.
export function trialDescription(rows: { role?: unknown }[], summary: { requested?: unknown; total?: unknown; truncated?: unknown }) {
  const requested = typeof summary.requested === 'number' ? summary.requested : undefined
  const total = typeof summary.total === 'number' ? summary.total : rows.length
  if (summary.truncated || total > rows.length) {
    return 'Showing ' + rows.length + ' of ' + total + ' fits' + (requested != null ? ' · Search budget ' + requested : '')
  }
  const tuning = rows.filter(row => row.role === 'Optuna').length
  const baselines = rows.filter(row => row.role === 'comparator' || row.role === 'untuned baseline').length
  const other = rows.length - tuning - baselines
  const plural = (n: number, label: string) => n + ' ' + label + (n === 1 ? '' : 's')
  return [
    ...(tuning ? [plural(tuning, 'search trial')] : []),
    ...(baselines ? [plural(baselines, 'baseline fit')] : []),
    ...(other ? [plural(other, tuning || baselines ? 'other fit' : 'fit')] : []),
    ...(requested != null && requested !== tuning ? ['Search budget ' + requested] : []),
  ].join(' · ')
}

/** Describe the recorded comparison. The server owns the outcome and checks
 * margins before rounding. A relative margin requires a positive baseline. */
export function championExplanation(decision: Decision, format: (n: number) => string) {
  const { policy, incumbentRevision } = decision
  if (!incumbentRevision) return 'No incumbent was available. Only the absolute quality and evidence gates apply.'
  const primary = decision.comparisons.find(c => c.kind === 'champion')
  if (!primary) return 'No champion comparison was recorded.'
  if (!primary.comparable || primary.improvement == null) return primary.reason.replace(policy.metric, metricName(policy.metric))
  const change = primary.improvement
  const comparison = change === 0 ? 'tied' : 'was ' + format(Math.abs(change)) + (change > 0 ? ' better than' : ' worse than')
  const lead = 'The candidate ' + comparison + ' champion revision ' + incumbentRevision + '. '
  if (policy.relative && primary.relative == null) return lead + 'Relative improvement requires a positive baseline.'
  const required = policy.relative ? Number((policy.margin * 100).toPrecision(15)) + '% relative' : policy.margin + ' absolute'
  const result = primary.outcome === 'improved but below margin' ? 'The gain fell below the required ' : 'The rule requires '
  return lead + result + required + ' improvement.'
}

export function qualityResult(rule: Rule, value: number | null | undefined) {
  if (value == null || !Number.isFinite(value)) return 'Undefined'
  return (rule.direction === 'maximize' ? value >= rule.quality : value <= rule.quality) ? 'Passed' : 'Failed'
}

export function elapsed(start?: string, finish?: string) {
  if (!start || !finish) return 'Unreported'
  const seconds = Math.floor((Date.parse(finish) - Date.parse(start)) / 1000)
  if (!Number.isFinite(seconds) || seconds < 0) return 'Unreported'
  if (seconds < 60) return seconds + ' s'
  if (seconds < 3600) return Math.floor(seconds / 60) + ' min ' + seconds % 60 + ' s'
  return Math.floor(seconds / 3600) + ' h ' + Math.floor(seconds % 3600 / 60) + ' min'
}
