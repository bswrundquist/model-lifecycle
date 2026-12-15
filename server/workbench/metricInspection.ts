import { z } from 'zod'
import type { Json, Run, Task } from '../../src/corporate'
import { declaredRule, optionKey, policyTitles, type AdjustableRule } from '../../src/operatingRules'
import { metricNames } from '../../src/workbenchMetrics'
import { requireRole, type Principal } from './auth'
import { adjustableRule, checkSettings, operatingRule } from './config'
import { digest, ensure, now, scope, uid, type Context } from './core'
import { access } from './google'
import { invoke } from './process'

const count = z.int().nonnegative()
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const metricMap = z.record(z.string().regex(/^[a-z0-9_]+$/), z.number().nullable())
const query = z
  .strictObject({
    runId: z.string().regex(/^run-[a-z0-9-]+$/),
    previewCutoff: z.number().min(0).max(1).optional(),
    previewRule: adjustableRule.optional(),
  })
  .refine((q) => !q.previewRule || q.previewCutoff == null, 'Choose one rule or cutoff to preview.')
const option = z.strictObject({
  name: z.enum([...Object.keys(policyTitles), 'preview', 'argmax']),
  // The producer has one sentinel just above 1 for predicting no positives.
  cutoff: z
    .number()
    .min(0)
    .max(1 + Number.EPSILON)
    .nullable(),
  selected: z.boolean(),
  metrics: metricMap.nullable(),
})
const checked = z.strictObject({
  ok: z.literal(true),
  checks: z.strictObject({
    test: count,
    baseline: count,
    dummy: count,
    intervals: count,
    boundsReplayed: z.boolean(),
    resamples: count,
  }),
  testRows: count,
  selectionRows: count,
  selectionPatients: count,
  options: z.array(option).max(16),
})
const classLabel = z.union([z.string(), z.int(), z.boolean()])
const development = z.strictObject({
  classOrder: z.array(classLabel).min(2),
  positiveClass: classLabel.nullable(),
  rules: z.record(z.string(), operatingRule),
  pricing: z
    .strictObject({
      fp_cost: z.number().nonnegative(),
      fn_cost: z.number().nonnegative(),
      perRow: z.record(z.string(), z.number().nonnegative().nullable()),
    })
    .optional(),
})

// Keep the producer's measurement at its original costs. Include a second,
// consistently priced series for the on-screen comparison and its export.
export function comparisonTerms(
  task: Task,
  config: Json,
  rows: number,
  options: z.infer<typeof option>[],
  preview?: AdjustableRule,
) {
  if (task === 'regression') return
  const thresholds = config.thresholds as Record<string, number>
  const prices = preview?.deployment === 'min_cost' ? preview : thresholds
  const { fp_cost, fn_cost } = prices
  const rules = new Map<string, unknown>()
  const perRow: Record<string, number | null> = {}
  for (const o of options) {
    const key = optionKey(o)
    ensure(!rules.has(key), 'Duplicate development rule in the scoring response.', 409)
    if (task === 'multiclass') {
      rules.set(key, { min_confidence: o.cutoff })
      continue
    }
    rules.set(
      key,
      o.name === 'preview'
        ? (preview ?? { deployment: 'fixed', fixed: o.cutoff })
        : declaredRule(task, { thresholds: { ...thresholds, deployment: o.name } }),
    )
    const m = o.metrics
    if (m) {
      ensure(
        rows > 0 &&
          m.sample_count === rows &&
          m.fp != null &&
          m.fn != null &&
          Number.isInteger(m.fp) &&
          Number.isInteger(m.fn) &&
          m.fp >= 0 &&
          m.fn >= 0 &&
          m.fp + m.fn <= rows,
        'Development counts do not match threshold-split support.',
        409,
      )
      perRow[key] = (m.fp * fp_cost + m.fn * fn_cost) / rows
    } else perRow[key] = null
  }
  return development.parse({
    positiveClass: config.positive_class ?? null,
    classOrder: config.class_order,
    rules: Object.fromEntries(rules),
    ...(task === 'binary' && { pricing: { fp_cost, fn_cost, perRow } }),
  })
}
export const metricInspection = checked.extend({
  runId: z.string(),
  model: z.string(),
  environment: z.string(),
  at: z.iso.datetime(),
  task: z.enum(['binary', 'multiclass', 'regression']),
  splitId: hash,
  basisId: hash,
  modelVersion: hash,
  revision: hash,
  configuration: hash,
  selectionSplit: z.literal('threshold'),
  evaluationSplit: z.literal('test'),
  policy: z.record(z.string(), z.json()),
  previewRule: adjustableRule.optional(),
  development: development.optional(),
  finalMetrics: z.strictObject({
    test: metricMap,
    baseline: metricMap,
    dummy: metricMap,
    definitions: z.record(z.string(), z.tuple([z.string(), z.string(), z.string()]).nullable()),
    undefinedReasons: z.record(z.string(), z.string()),
  }),
  evidence: z.array(
    z.strictObject({
      path: z.string(),
      uri: z.string(),
      generation: z.string(),
      sha256: hash,
    }),
  ),
})
export type MetricInspection = z.infer<typeof metricInspection>

export async function inspectMetrics(
  ctx: Context,
  actor: Principal,
  body: unknown,
): Promise<MetricInspection> {
  const q = query.parse(body)
  const r = await ctx.store.get<Run>('run', q.runId)
  ensure(r && r.id === q.runId, 'Run not found.', 404)
  requireRole(actor, r.model, r.environment)
  const receipt = r.receipt
  const { settings, pipeline, dataset } = r.resolved
  ensure(
    receipt && r.ingestion === 'verified' && pipeline.adapter === 'healthpipe-v1',
    'This check requires a verified Healthpipe archive.',
    409,
  )
  ensure(
    receipt.archiveUri === r.resolved.archiveUri &&
      receipt.model === r.model &&
      receipt.environment === r.environment &&
      receipt.configSha256 === r.resolved.configSha256 &&
      dataset.environment === r.environment &&
      dataset.model === r.model,
    'Reconcile the registered evidence for this model and environment.',
    409,
  )
  ensure(pipeline.task !== 'regression' || q.previewCutoff === undefined, 'Regression has no cutoff.')
  ensure(pipeline.task === 'binary' || !q.previewRule, 'Only binary models support adjustable alert rules.')
  checkSettings(ctx, settings, dataset, pipeline)
  const files = new Set([
    'predictions.parquet',
    'splits.parquet',
    'metrics.json',
    'bundle/manifest.json',
    'config.resolved.json',
    'uncertainty.json',
  ])
  if (pipeline.task !== 'regression') files.add('policies.json')
  const evidence = receipt.artifacts
    .filter((a) => files.has(a.path))
    .map(({ path, uri, sha256, generation }) => ({ path, uri, sha256, generation }))
  ensure(evidence.length === files.size, 'Pinned metric files are incomplete. Reconcile the archive.', 409)
  const at = now()
  let success = false
  try {
    const token = await access(ctx, settings.evaluator)
    const result = checked.parse(
      await invoke(
        ctx,
        'check-metrics',
        {
          ...scope(r),
          ...q,
          project: settings.project,
          configSha256: receipt.configSha256,
          commit: pipeline.commit,
          receipt,
        },
        pipeline,
        token,
      ),
    )
    const roles = r.resolved.split.roles as { name: string; rows: number; patients: number }[]
    const development = roles.find((role) => role.name === 'threshold')
    ensure(
      result.testRows === receipt.basis.rows &&
        result.selectionRows === development?.rows &&
        result.selectionPatients === development.patients,
      'Split support differs from the run record.',
      409,
    )
    const selected = result.options.filter((o) => o.selected)
    const proposed = result.options.filter((o) => o.name === 'preview')
    ensure(
      proposed.length === (q.previewRule || q.previewCutoff != null ? 1 : 0) &&
        (q.previewCutoff == null || proposed[0]?.cutoff === q.previewCutoff) &&
        result.options.every((o) => (o.metrics == null) === (o.cutoff == null)),
      'The returned threshold results differ from this request.',
      409,
    )
    ensure(
      pipeline.task === 'regression'
        ? !result.options.length
        : selected.length === 1 &&
            selected[0].cutoff ===
              receipt.metrics[pipeline.task === 'binary' ? 'threshold' : 'min_confidence'],
      'The reported operating rule differs from the archived model.',
      409,
    )
    const finalMetrics = {
      test: receipt.metrics,
      baseline: receipt.internal,
      dummy: receipt.dummy,
      undefinedReasons: receipt.undefinedReasons ?? {},
      definitions: Object.fromEntries(Object.keys(receipt.metrics).map((k) => [k, metricNames[k] ?? null])),
    }
    for (const series of ['test', 'baseline', 'dummy'] as const)
      ensure(
        result.checks[series] === Object.keys(finalMetrics[series] ?? {}).length,
        'The verified metric count differs from the recorded receipt.',
        409,
      )
    const terms = comparisonTerms(
      pipeline.task,
      r.resolved.config,
      result.selectionRows,
      result.options,
      q.previewRule,
    )
    const report = metricInspection.parse({
      ...result,
      runId: r.id,
      ...scope(r),
      at,
      task: pipeline.task,
      evidence,
      selectionSplit: 'threshold',
      evaluationSplit: 'test',
      configuration: r.resolved.hash,
      basisId: receipt.basis.id,
      splitId: r.resolved.split.id,
      modelVersion: receipt.selectedModel.id,
      revision: digest({ evidence, q, result, finalMetrics, terms }),
      finalMetrics,
      previewRule: q.previewRule,
      development: terms,
      policy: (receipt.runtime as { policy: object }).policy,
    })
    success = true
    return report
  } finally {
    await ctx.store.transaction((tx) =>
      tx.put(
        'audit',
        uid(),
        { at, runId: r.id, requestHash: digest(q), success },
        { ...scope(r), actor: actor.id, action: 'check-metrics' },
      ),
    )
  }
}
