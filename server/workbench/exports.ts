import { z } from 'zod'
import type { Dataset, Run } from '../../src/corporate'
import { evidence, runEvidence } from '../../src/wbExport'
import { ensure, now, scope, uid, type Context } from './core'
import { requireRole, type Principal } from './auth'
import { keys } from './config'
import { visibleConfiguration } from './dashboard'
import type { Prepared } from './preflight'

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/)
const kind = z.enum([
  'run',
  'requested',
  'resolved',
  'receipt',
  'execution',
  'comparison',
  'metrics',
  'runtime',
  'evaluation',
  'artifacts',
  'lineage',
  'approvals',
  'handoff',
])
const auditRequest = z.strictObject({
  type: z.union([kind, z.enum(['configuration', 'preflight', 'catalog-event', 'source-manifest', 'monthly-report', 'metric-check'])]),
  id,
  action: z.enum(['copy', 'download']),
  records: z
    .array(z.strictObject({ collection: z.enum(keys), id, revision: z.number().int().nonnegative() }))
    .max(10000)
    .optional(),
  model: id.optional(),
  environment: id.optional(),
  revision: z.number().int().nonnegative().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
})

async function audit(
  ctx: Context,
  a: Principal,
  request: z.infer<typeof auditRequest>,
  s: { model?: string; environment?: string },
) {
  await ctx.store.transaction((tx) =>
    tx.put(
      'audit',
      uid(),
      {
        id: request.id,
        type: request.type,
        at: now(),
        records: request.records?.length,
      },
      { ...s, actor: a.id, action: 'export-' + request.action },
    ),
  )
}

// The browser exports the exact evidence on screen. Re-check the grants at
// the action boundary. Never upload user-entered JSON or embed it in the audit.
export async function authorizeExport(ctx: Context, a: Principal, body: unknown) {
  const q = auditRequest.parse(body)
  if (q.type === 'monthly-report') {
    const {id,model,environment,sha256} = q
    const {ref} = await (await import('./monthly')).registeredReport(ctx,a,{id,model,environment,sha256})
    await audit(ctx,a,q,{model:ref.model,environment:ref.environment})
  } else if (q.type === 'source-manifest') {
    const { model, environment, revision } = q
    ensure(model && environment && revision !== undefined, 'Specify the publication and revision.')
    requireRole(a, model, environment)
    await ctx.store.transaction(async tx => {
      const d = await tx.get<Dataset>('dataset', q.id)
      ensure(d && d.model === model && d.environment === environment, 'Publication unavailable.', 404)
      ensure(d.revision === revision, 'Publication changed. Inspect the current revision before exporting.', 409)
      tx.put('audit', uid(), { id: d.id, type: q.type, revision, at: now() },
        { model, environment, actor: a.id, action: 'export-' + q.action })
    })
  } else if (q.type === 'configuration') {
    ensure(q.records?.length, 'Select one or more configuration records.')
    const visible = await visibleConfiguration(ctx, a, q.records.filter(r => r.collection === 'pipelines').map(r => r.id))
    for (const record of q.records) {
      ensure(
        visible[record.collection].some((row) => row.id === record.id && row.revision === record.revision),
        'Configuration changed or is no longer visible. Refresh the workspace.',
        403,
      )
    }
    await audit(ctx, a, q, {})
  } else if (q.type === 'catalog-event') {
    requireRole(a, q.model ?? '*', q.environment ?? '*')
    await audit(ctx, a, q, { model: q.model, environment: q.environment })
  } else {
    const r = await ctx.store.get<Run>('run', q.id)
    if (r) {
      requireRole(a, r.model, r.environment)
      ensure(q.type !== 'handoff' || r.handoff, 'Handoff has not been issued.', 409)
      await audit(ctx, a, q, scope(r))
    } else {
      const review = await ctx.store.get<Prepared>('quota', 'review-' + q.id)
      ensure(
        review &&
          review.actor === a.id &&
          ['preflight', 'requested', 'resolved', 'execution'].includes(q.type),
        'Export unavailable.',
        403,
      )
      requireRole(a, review.request.model, review.request.environment)
      await audit(ctx, a, q, { model: review.request.model, environment: review.request.environment })
    }
  }
  return { authorized: true }
}

// A machine client can retrieve the authoritative evidence without using a
// browser, including exactly the handoff bytes represented by the JSON object.
export async function runExport(ctx: Context, a: Principal, record: string, exportType: string) {
  const q = { id: id.parse(record), type: kind.parse(exportType), action: 'download' as const }
  const r = await ctx.store.get<Run>('run', q.id)
  ensure(r, 'Run not found.', 404)
  requireRole(a, r.model, r.environment)
  const value = runEvidence(r)[q.type]
  ensure(value, 'The requested evidence is not ready.', 409)
  await audit(ctx, a, q, scope(r))
  return {
    filename: [r.model, r.environment, q.type, r.id, 'v1.json'].join('-'),
    value: q.type === 'handoff' ? value : evidence(q.type, r.id, value),
  }
}
