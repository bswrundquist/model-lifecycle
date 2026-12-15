import { z } from 'zod'
import type { Run } from '../../src/corporate'
import { policy, requireRole, type Principal } from './auth'
import { digest, ensure, Problem, scope, type Context } from './core'
import type { Work } from './commands'

const sha = z.string().regex(/^[a-f0-9]{64}$/)
const name = z.string().regex(/^[a-z][a-z0-9-]{0,127}$/)
const base = z.strictObject({
  eventId: z.string().regex(/^[a-zA-Z0-9_.:-]{1,180}$/),
  producer: z.string().min(1).max(256),
  model: name,
  environment: name,
  runId: name,
  job: z.string().max(512),
  hash: sha,
  observedAt: z.iso.datetime({ offset: true }),
})
const notice = z.discriminatedUnion('type', [
  base.extend({
    type: z.literal('job'),
    state: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
  }),
  base.extend({
    type: z.literal('object'),
    uri: z.string().max(2048),
    generation: z.string().max(64),
    sha256: sha,
  }),
])

// Notifications are wakeups. The worker observes Vertex / the pinned object
// independently. Receipt validation and terminal transitions have one owner.
export async function notify(ctx: Context, a: Principal, body: unknown) {
  const n = notice.parse(body)
  ensure(
    a.id === n.producer && policy(ctx).eventProducers.includes(a.id),
    'Unregistered event producer.',
    403,
  )
  requireRole(a, n.model, n.environment, 'contributor')
  const id = 'notice-' + digest([n.producer, n.eventId])
  const hash = digest(n)
  try {
    return await ctx.store.transaction(async (tx) => {
      const r = await tx.get<Run>('run', n.runId)
      ensure(
        r &&
          n.model === r.model &&
          n.environment === r.environment &&
          r.resolved.job === n.job &&
          r.resolved.hash === n.hash,
        'Event does not match the submitted identity.',
        409,
      )
      if (n.type === 'object') {
        const registered = [...(r.receipt?.artifacts ?? []), ...(r.priorRepairs ?? []), r.repair]
        ensure(
          n.uri.startsWith(r.resolved.archiveUri + '/') &&
            registered.some(
              (p) => p?.uri === n.uri && p.generation === n.generation && p.sha256 === n.sha256,
            ),
          'Storage notice must identify an exact registered object generation and digest.',
          409,
        )
      }
      const prior = await tx.get<{ hash: string }>('audit', id)
      if (prior?.hash === hash) return { status: 'duplicate' }
      // Keep the immutable producer event ID even on a cross-scope collision.
      // Use a distinct document key for a conflicting delivery so the store can
      // quarantine it without trying to reassign the original audit record.
      tx.put(
        'audit',
        prior ? id + '-' + hash : id,
        { hash, notice: n },
        { ...scope(r), eventId: id, actor: a.id, action: 'notification' },
      )
      const w = await tx.get<Work>('work', n.runId)
      const active = r.execution === 'running' || r.execution === 'cancel requested'
      if (
        w &&
        !w.done &&
        active &&
        w.kind === 'train' &&
        Date.parse(n.observedAt) >= Date.parse(r.observedAt)
      ) {
        tx.put('work', n.runId, { ...w, due: 0 }, { project: false })
        return { status: 'refresh requested' }
      }
      return { status: 'recorded only' }
    })
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Event ID conflicts'))
      throw new Problem(error.message, 409)
    throw error
  }
}
