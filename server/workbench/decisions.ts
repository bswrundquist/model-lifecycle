import { Decimal } from 'decimal.js'
import type { Binding, Champion, Comparison, Decision, Metrics, Policy, Rule, Run } from '../../src/corporate'
import { digest, ensure } from './core'
// Two finite JSON numbers can differ by over 600 decimal places. Keep all
// significant digits until comparison, including products for relative gates.
const Exact = Decimal.clone({ precision: 700 })
export type Reference = { id: string; date: string; metrics: Metrics; basisId: string; reevaluated?: boolean }

// Net benefit prices a false alert using odds at the *applied* cutoff. Two
// otherwise identical test cohorts do not make different prices comparable.
export function sameUtility(metric: string, candidate: Metrics, baseline: Metrics) {
  return metric !== 'net_benefit' || (candidate.threshold != null && candidate.threshold === baseline.threshold)
}
export function evidenceHash(run: Run) {
  return digest({
    run: run.id,
    operation: run.operationId,
    model: run.model,
    environment: run.environment,
    configuration: run.resolved,
    receipt: run.receipt,
    card: run.repair ?? run.receipt?.card,
  })
}
export function compare(
  kind: Comparison['kind'],
  policy: Policy,
  basisId: string,
  candidate: number | null,
  base?: Reference,
  candidateMetrics: Metrics = {},
): Comparison {
  const baseline = base?.metrics[policy.metric] ?? null
  const result: Comparison = {
    kind,
    baselineId: base?.id,
    date: base?.date,
    candidate,
    baseline,
    rawDelta: null,
    improvement: null,
    relative: null,
    comparable: false,
    basisId,
    reevaluated: base?.reevaluated,
    outcome: 'no baseline',
    reason: 'No ' + kind + ' baseline on record.',
  }
  if (!base) return result
  if (base.basisId !== basisId)
    return {
      ...result,
      outcome: 'not comparable',
      reason: 'The evaluation population or metric definition differs. Re-evaluate on a common basis.',
    }
  if (!sameUtility(policy.metric, candidateMetrics, base.metrics))
    return {
      ...result,
      outcome: 'not comparable',
      reason: 'Net benefit requires the same frozen cutoff for both models. Different cutoffs change the cost of a false alert.',
    }
  if (candidate === null || baseline === null)
    return {
      ...result,
      outcome: 'insufficient evidence',
      reason: 'The producer did not supply a defined ' + policy.metric + ' for both models.',
    }
  const raw = new Exact(candidate).minus(baseline)
  const gain = policy.direction === 'maximize' ? raw : raw.negated()
  const relative = baseline > 0 ? gain.div(baseline) : null
  const required = policy.relative ? new Exact(policy.margin).times(baseline) : policy.margin
  const outcome = gain.isZero()
    ? 'tied'
    : gain.lt(0)
      ? 'worse'
      : policy.relative && !relative
        ? 'insufficient evidence'
        : gain.lt(required)
          ? 'improved but below margin'
          : 'improved'
  const reason =
    policy.relative && !relative
      ? 'Relative improvement requires a positive baseline.'
      : policy.metric +
        ' ' +
        outcome +
        ' against ' +
        base.id +
        '. Required ' +
        (policy.relative ? 'relative ' : 'absolute ') +
        'improvement ' +
        policy.margin +
        '.'
  return {
    ...result,
    rawDelta: Number.isFinite(raw.toNumber()) ? raw.toNumber() : null,
    improvement: Number.isFinite(gain.toNumber()) ? gain.toNumber() : null,
    relative: relative && Number.isFinite(relative.toNumber()) ? relative.toNumber() : null,
    comparable: true,
    outcome,
    reason,
  }
}
function passes(rule: Rule, metrics: Metrics) {
  const score = metrics[rule.metric]
  return score != null && (rule.direction === 'maximize' ? score >= rule.quality : score <= rule.quality)
}
export function decide(
  r: Run,
  b: Binding,
  champion: Champion | null,
  incumbent?: Reference,
  previous?: Reference,
): Decision {
  const receipt = r.receipt
  ensure(receipt, 'Verify the training archive first.')
  const p = b.policy,
    score = receipt.metrics[p.metric] ?? null,
    basis = receipt.basis.id
  ensure(
    !champion || champion.runId === incumbent?.id,
    'Incumbent evidence is missing. Reconcile before deciding.',
    409,
  )
  const primary = compare('champion', p, basis, score, incumbent, receipt.metrics)
  const comparisons = [
    primary,
    compare('previous', p, basis, score, previous, receipt.metrics),
    compare(
      'internal',
      p,
      basis,
      score,
      receipt.internalName
        ? { id: receipt.internalName, metrics: receipt.internal, date: receipt.finishedAt, basisId: basis }
        : undefined,
      receipt.metrics,
    ),
  ]
  if (receipt.dummy && Object.keys(receipt.dummy).length)
    comparisons.push(
      compare('dummy', p, basis, score, {
        id: 'Pipeline dummy predictor',
        metrics: receipt.dummy,
        date: receipt.finishedAt,
        basisId: basis,
      }, receipt.metrics),
    )
  const reasons: string[] = []
  if (champion && primary.outcome !== 'improved') reasons.push(primary.reason)
  for (const rule of [p, ...p.guardrails])
    if (!passes(rule, receipt.metrics))
      reasons.push(
        rule.metric +
          ' must be ' +
          (rule.direction === 'maximize' ? 'at least ' : 'at most ') +
          rule.quality +
          '.',
      )
  if (!Number.isSafeInteger(receipt.basis.rows) || receipt.basis.rows < p.minRows)
    reasons.push('At least ' + p.minRows + ' test observations are required.')
  if (p.requireCard && r.card !== 'verified') reasons.push('A verified model card is required.')
  const decision = {
    comparisons,
    incumbentRevision: champion?.revision ?? 0,
    policy: p,
    eligible: !reasons.length,
    reasons,
    bindingRevision: b.revision,
    evidenceHash: evidenceHash(r),
  }
  return {
    ...decision,
    hash: digest({
      decision,
      candidate: receipt.selectedModel,
      run: r.id,
      config: r.resolved.hash,
      basis: receipt.basis,
      metrics: receipt.metrics,
      card: r.repair ?? receipt.card,
      incumbent,
    }),
  }
}
