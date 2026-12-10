import { isDeepStrictEqual } from 'node:util'
import { byId, type Database } from '../src/domain/types'
import { z, ZodError } from 'zod'
import { environmentExport, projectHandoffs, releaseProblem, type ReleaseRecord } from '../src/domain/environments'
import { environmentEnvelopeSchema } from '../src/domain/qa'
import { matchesBinding, activeBinding } from '../src/domain/bindings'
import type { Connect, Plugin } from 'vite'
import { atomic, isTrusted, localRequest, persistShared, readShared, trustReceipt } from './workspace'

/**
 * A release consumer accepts a Prod handoff only when the model was retrained and passed the
 * champion rule in QA and again in Prod, and the submitted JSON is exactly what the app exported.
 */
export function verifyRelease(
  db: Database,
  id: string,
  submitted: unknown,
  trusted: (identity: string, value: unknown) => boolean = isTrusted,
): void {
  environmentEnvelopeSchema.parse(submitted)
  const handoff = byId(db.environmentHandoffs ?? [], id)
  const list = projectHandoffs(db, handoff.projectId)
  const qa = list.find((r) => r.stage === 'qa')
  const passed = (h: typeof handoff | undefined) =>
    h?.evaluation?.outcome === 'passed' && trusted('environment-evaluation:' + h.id, h.evaluation)
  if (
    handoff.mode !== 'live' ||
    handoff.stage !== 'prod' ||
    list.find((r) => r.stage === 'prod')?.id !== handoff.id ||
    !qa ||
    qa.id !== handoff.qaHandoffId ||
    !matchesBinding(handoff.resources, activeBinding('prod')) ||
    !passed(qa) ||
    !passed(handoff) ||
    !isDeepStrictEqual(
      submitted,
      JSON.parse(JSON.stringify(environmentExport(db, handoff.projectId, id))),
    )
  )
    throw Error('Release verification failed. Check the QA and Prod evaluations, model and destination.')
}
const releaseReport = z.strictObject({
  handoff: z.record(z.string(), z.unknown()),
  serving_ref: z.string().trim().min(1).max(300),
  released_by: z.string().trim().min(1).max(200),
  released_at: z.iso.datetime({ offset: true }).optional(),
})

/** A release report that is missing or misnames its own fields, as opposed to a handoff that fails. */
export class ReleaseReportError extends Error {}

/** Zod issues as one readable line, such as "handoff.stage Invalid input; serving_ref Too small". */
export function describeIssues(error: ZodError): string {
  return error.issues.map((i) => (i.path.length ? i.path.join('.') + ' ' : '') + i.message).join('; ')
}

/**
 * The release workflow reports a deployment after it verified the Prod handoff. The server checks the
 * same handoff again, then records the release once so the app can show what is serving.
 */
export function recordRelease(report: unknown, now = Date.now()): ReleaseRecord {
  const parsed = releaseReport.safeParse(report)
  // A malformed report names the fields it needs. Envelope errors from verifyRelease keep their own detail.
  if (!parsed.success)
    throw new ReleaseReportError(
      'Send handoff, serving_ref and released_by: ' + describeIssues(parsed.error),
    )
  const input = parsed.data
  const releasedAt = input.released_at ? Date.parse(input.released_at) : now
  if (releasedAt > now + 5 * 60_000) throw Error('The release time is in the future.')
  return atomic(() => {
    const current = readShared().db
    const id = String(input.handoff.handoff_id ?? '')
    verifyRelease(current, id, input.handoff)
    const target = byId(current.environmentHandoffs ?? [], id)
    const at = new Date(releasedAt).toISOString()
    const problem = releaseProblem(current, target, at)
    if (problem) throw Error(problem)
    const record: ReleaseRecord = {
      releasedAt: at,
      servingRef: input.serving_ref,
      releasedBy: input.released_by,
      mode: 'live',
    }
    target.release = record
    trustReceipt('environment-release:' + id, record)
    persistShared(current)
    return record
  })
}

async function readBody(req: Connect.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const part of req) {
    const bytes = Buffer.from(part)
    size += bytes.length
    if (size > 512 * 1024) throw Error('Handoff is too large.')
    chunks.push(bytes)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function releaseConsumerPlugin(): Plugin {
  const handler: Connect.NextHandleFunction = async (req, res, next) => {
    const path = req.url?.split('?')[0]
    if (path !== '/api/release/verify' && path !== '/api/release/record') return next()
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    try {
      if (!localRequest(req) || req.method !== 'POST') {
        res.statusCode = 403
        res.end('{}')
        return
      }
      const submitted = (await readBody(req)) as Record<string, unknown>
      if (path === '/api/release/record') {
        const release = recordRelease(submitted)
        res.end(JSON.stringify({ recorded: true, handoff: (submitted.handoff as { handoff_id?: string }).handoff_id, release }))
        return
      }
      const db = readShared().db
      const handoff = byId(db.environmentHandoffs ?? [], String(submitted.handoff_id))
      verifyRelease(db, handoff.id, submitted)
      res.end(
        JSON.stringify({
          verified: true,
          handoff: handoff.id,
          model_version_id: handoff.evaluation!.measurement.modelVersion,
          bundle: handoff.evaluation!.measurement.proof?.artifact,
        }),
      )
    } catch (e) {
      res.statusCode = 400
      // A handoff that does not match the export format names its fields instead of returning raw Zod JSON.
      const error =
        e instanceof ZodError
          ? 'The handoff does not match the exported format: ' + describeIssues(e)
          : e instanceof Error
            ? e.message
            : 'Release request failed.'
      res.end(JSON.stringify({ error }))
    }
  }
  return {
    name: 'verify-release-handoff',
    configureServer: (s) => {
      s.middlewares.use(handler)
    },
    configurePreviewServer: (s) => {
      s.middlewares.use(handler)
    },
  }
}
