import { strict as assert } from 'node:assert'
import test from 'node:test'
import { operatingRule } from '../../server/workbench/config'
import { compare } from '../../server/workbench/decisions'
import { comparisonTerms } from '../../server/workbench/metricInspection'
import type { Policy, Run } from '../../src/corporate'
import {
  declaredRule,
  describeRule,
  frozenComparator,
  policyTitles,
  selectedResult,
  type RuleName,
} from '../../src/operatingRules'
import { ruleFor, suggestedRule } from '../../src/workbench/OperatingRule'
import { href, parseHash } from '../../src/workbench/navigation'

const example = {
  fixed: 0.375,
  beta: 0.75,
  fn_cost: 4.5,
  fp_cost: 0,
  min_precision: 0.8,
  min_recall: 0.695,
  max_alert_rate: 0.125,
}
function source(task: string) {
  return {
    resolved: { model: { task }, pipeline: { adapter: 'healthpipe-v1' }, config: { thresholds: example } },
    receipt: {},
  } as unknown as Run
}
test('every binary draft uses only the native fields for that policy and preserves historical constraints', () => {
  const names = Object.keys(policyTitles) as RuleName[]
  assert.equal(names.length, 14)
  for (const deployment of names) {
    const current = ruleFor(deployment, source('binary'))
    const pinned = declaredRule('binary', { thresholds: { ...example, deployment } })
    assert.deepEqual(operatingRule.parse(current), pinned)
    assert.deepEqual(suggestedRule(source('binary'), deployment), current)
    assert.ok(describeRule(pinned).length > 4)
    assert.equal(
      Object.keys(current).length,
      ['best_f_beta', 'fixed'].includes(deployment) || deployment.includes('_at_')
        ? 2
        : deployment === 'min_cost'
          ? 3
          : 1,
    )
  }
  assert.deepEqual(suggestedRule(source('binary'), 'fixed'), { deployment: 'fixed', fixed: 0.375 })
  assert.deepEqual(operatingRule.parse({ min_confidence: 0 }), { min_confidence: 0 })
  assert.equal(declaredRule('regression', { thresholds: { min_confidence: 0.25 } }), undefined)
})
test('cutoff deep links preserve zero, one, and precision and cannot supply arbitrary configuration', () => {
  for (const v of [0, 1, 0.12345678901234568]) {
    const link = parseHash(href('train', { study: 'run-123', rule: 'preview', cutoff: String(v) }))
    assert.deepEqual(suggestedRule(source('binary'), link.rule, link.cutoff), {
      deployment: 'fixed',
      fixed: v,
    })
    assert.deepEqual(suggestedRule(source('multiclass'), link.rule, link.cutoff), { min_confidence: v })
    assert.equal(suggestedRule(source('regression'), link.rule, link.cutoff), undefined)
  }
  for (const v of ['-1', '1.0001', ' ', 'Infinity', 'not-a-number']) {
    assert.equal(suggestedRule(source('binary'), 'preview', v), undefined)
  }
  assert.equal(suggestedRule(source('binary'), '__proto__'), undefined)
  assert.equal(suggestedRule(source('multiclass'), 'best_f2'), undefined)
  assert.equal(parseHash(href('train', { rule: 'preview', cutoff: '0.1' })).rule, undefined)
})
test('reject mixed rules, unbounded probabilities and invalid error costs', () => {
  for (const bad of [
    { deployment: 'fixed', fixed: 1.1 },
    { deployment: 'fixed', fixed: null },
    { deployment: 'best_f2', fixed: 0.5 },
    { deployment: 'min_cost', fp_cost: 0, fn_cost: 0 },
    { deployment: 'min_cost', fp_cost: 1, fn_cost: -1 },
    { deployment: 'best_f_beta', beta: 0 },
    { deployment: 'recall_at_max_alert_rate', max_alert_rate: -0.01 },
    { deployment: 'best_f1', min_confidence: 0.2 },
    { min_confidence: NaN },
    { min_confidence: '0.2' },
  ])
    assert.equal(operatingRule.safeParse(bad).success, false)
})
test('net benefit at a different threshold uses a different utility and cannot satisfy an improvement gate', () => {
  const policy = { metric: 'net_benefit', direction: 'maximize', margin: 0, relative: false } as Policy
  const base = {
    id: 'old',
    date: '2026-01-01',
    metrics: { net_benefit: 0.1, threshold: 0.5 },
    basisId: 'pinned',
  }
  const mismatch = compare('champion', policy, 'pinned', 0.3, base, { threshold: 0.49 })
  assert.equal(mismatch.outcome, 'not comparable')
  assert.equal(mismatch.improvement, null)
  assert.equal(compare('champion', policy, 'pinned', 0.3, base, { threshold: 0.5 }).outcome, 'improved')
  assert.equal(
    compare(
      'previous',
      { ...policy, metric: 'recall' },
      'pinned',
      0.3,
      { ...base, metrics: { recall: 0.4, threshold: 0.5 } },
      { threshold: 0.1 },
    ).outcome,
    'worse',
  )
})

test('adjustable development rules carry the declared constraint into the next draft, never the learned cutoff', async () => {
  const { decodeConstraint, encodeConstraint } = await import('../../src/operatingRules')
  const rules = [
    { deployment: 'recall_at_max_alert_rate', max_alert_rate: 0.125 },
    { deployment: 'precision_at_min_recall', min_recall: 0.8 },
    { deployment: 'recall_at_min_precision', min_precision: 0.66 },
    { deployment: 'min_cost', fp_cost: 0, fn_cost: 127.45 },
    { deployment: 'best_f_beta', beta: 0.00000001 },
  ] as const
  for (const item of rules) {
    const constraint = encodeConstraint(item)
    assert.deepEqual(decodeConstraint(item.deployment, constraint), item)
    const draft = parseHash(href('train', { study: 'run-1', rule: item.deployment, constraint }))
    assert.deepEqual(suggestedRule(source('binary'), draft.rule, draft.cutoff, draft.constraint), item)
    assert.equal(suggestedRule(source('binary'), draft.rule, '0.375', draft.constraint), undefined)
    assert.equal(suggestedRule(source('multiclass'), draft.rule, undefined, draft.constraint), undefined)
  }
  for (const invalid of ['1.01', '', '0.2,0.1', 'Infinity', 'NaN', '0x2', '-0.1'])
    assert.equal(decodeConstraint('recall_at_max_alert_rate', invalid), undefined)
  for (const invalid of ['0,0', '3,', '1,2,3', '-1,2', '2e12,1'])
    assert.equal(decodeConstraint('min_cost', invalid), undefined)
})

test('frozen cutoff comparisons require the original same-scope, same-cohort decision evidence', () => {
  const make = (id: string, count: number) =>
    ({
      id,
      model: 'risk',
      environment: 'qa',
      ingestion: 'verified',
      resolved: { model: { task: 'binary' } },
      receipt: {
        runId: id,
        basis: { id: 'qa-test', rows: 100 },
        metrics: {
          sample_count: 100,
          threshold: 0.24,
          alert_count: count,
          fp: 2,
          fn: 3,
          roc_auc: 0.72,
        },
      },
      decision: {
        policy: { metric: 'roc_auc' },
        comparisons: [
          { kind: 'champion', baselineId: 'c', basisId: 'qa-test', baseline: 0.72, comparable: true },
          { kind: 'previous', baselineId: 'p', basisId: 'qa-test', baseline: 0.72, comparable: true },
        ],
      },
    }) as unknown as Run
  const candidate = make('candidate', 35),
    before = make('p', 50),
    champion = make('c', 45)
  assert.equal(frozenComparator(candidate, [before, champion], 'champion')?.metrics.alert_count, 45)
  assert.equal(frozenComparator(candidate, [before, champion], 'previous')?.metrics.alert_count, 50)
  for (const mutate of [
    (r: Run) => {
      r.environment = 'dev'
    },
    (r: Run) => {
      r.model = 'other'
    },
    (r: Run) => {
      r.receipt!.basis.id = 'old'
    },
    (r: Run) => {
      r.receipt!.metrics.roc_auc = 0.73
    },
    (r: Run) => {
      r.receipt!.metrics.fp = null
    },
    (r: Run) => {
      r.ingestion = 'pending'
    },
    (r: Run) => {
      r.receipt!.metrics.sample_count = 134
    },
  ]) {
    const other = structuredClone(champion)
    mutate(other)
    assert.equal(frozenComparator(candidate, [other], 'champion'), undefined)
  }
  candidate.decision!.comparisons[0].reevaluated = true
  assert.equal(frozenComparator(candidate, [champion], 'champion'), undefined)
})

test('an infeasible request cannot open a draft for a different cutoff', () => {
  const original = { name: 'best_f2', cutoff: 0.42, selected: true, metrics: {} }
  const options = [original, { name: 'preview', cutoff: null, selected: false, metrics: null }]
  assert.equal(selectedResult(options, ''), original)
  assert.equal(selectedResult(options, 'preview'), undefined)
  assert.equal(selectedResult(options, 'best_f2'), original)
  assert.equal(
    selectedResult([{ name: 'preview', cutoff: 0, selected: false, metrics: {} }], 'preview')?.cutoff,
    0,
  )
})

test('downloadable development pricing uses a single cost schedule without overwriting producer metrics', () => {
  const thresholds = { ...example, fp_cost: 1, fn_cost: 4 }
  const config = { thresholds, class_order: [false, true], positive_class: true }
  const m = { sample_count: 100, fp: 10, fn: 2, expected_cost: 0.18 }
  const original = { name: 'best_f2', cutoff: 0.28, selected: true, metrics: m }
  const options = [
    original,
    { name: 'preview', cutoff: 0.3, selected: false, metrics: { ...m, fp: 5, fn: 3 } },
    { name: 'recall_at_min_precision', cutoff: null, selected: false, metrics: null },
  ]
  const proposed = { deployment: 'min_cost' as const, fp_cost: 2, fn_cost: 9 }
  const result = comparisonTerms('binary', config, 100, options, proposed)!
  assert.deepEqual(result.classOrder, [false, true])
  assert.equal(result.positiveClass, true)
  assert.deepEqual(result.rules.preview, proposed)
  assert.deepEqual(result.rules.recall_at_min_precision, {
    deployment: 'recall_at_min_precision',
    min_precision: thresholds.min_precision,
  })
  assert.deepEqual(result.pricing?.perRow, { best_f2: 0.38, preview: 0.37, recall_at_min_precision: null })
  assert.equal(original.metrics.expected_cost, 0.18)
  assert.throws(() => comparisonTerms('binary', config, 101, options, proposed), /counts/)
  assert.throws(() => comparisonTerms('binary', config, 100, [original, original]), /Duplicate/)
  const result2 = comparisonTerms(
    'multiclass',
    { thresholds: {}, class_order: ['β', 'α', 'ω'] },
    100,
    [0, 0.7].map((cutoff) => ({ name: 'argmax', cutoff, selected: cutoff === 0, metrics: {} })),
  )!
  assert.deepEqual(result2.rules, {
    'confidence-0': { min_confidence: 0 },
    'confidence-0.7': { min_confidence: 0.7 },
  })
  assert.equal(result2.pricing, undefined)
  assert.equal(comparisonTerms('regression', {}, 0, []), undefined)
})
