import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Binding, Dataset, Pipeline, Profile } from '../../src/corporate'
import type { MonthlyRef, MonthlyReport } from '../../src/monthlyReports'
import { requireRole, type Principal } from './auth'
import { bindingId, checkSettings, merge } from './config'
import { ensure, now, uid, Problem, type Context } from './core'
import { access, google } from './google'
import { monthlyReport } from './monthlyContract'

const id = z.string().regex(/^[a-z][a-z0-9-]{0,61}$/)
const query = z.strictObject({ model: id, environment: id, id, sha256: z.string().regex(/^[a-f0-9]{64}$/) })
const MAX_REPORT = 512 * 1024

export async function registeredReport(ctx: Context, actor: Principal, request: unknown) {
  const q = query.parse(request)
  requireRole(actor, q.model, q.environment)
  const ref = ctx.monthlyReports?.find(
    (v) => v.id === q.id && v.model === q.model && v.environment === q.environment,
  )
  ensure(ctx.mode === 'cloud' && ref, 'Monthly report unavailable for this model and environment.', 404)
  ensure(ref.sha256 === q.sha256, 'The registered monthly report changed. Refresh Source Data.', 409)
  const binding = await ctx.store.get<Binding>('binding', bindingId(q.model, q.environment))
  ensure(
    binding && binding.model === q.model && binding.environment === q.environment,
    'Monthly report binding unavailable.',
    404,
  )
  const [profile, dataset, pipeline] = await Promise.all([
    ctx.store.get<Profile>('profile', binding.profile),
    ctx.store.get<Dataset>('dataset', binding.dataset),
    ctx.store.get<Pipeline>('pipeline', binding.pipeline),
  ])
  ensure(
    profile &&
      pipeline &&
      profile.id === q.environment &&
      dataset &&
      dataset.environment === q.environment &&
      dataset.model === q.model &&
      dataset.dataProject === ref.dataProject &&
      dataset.sensitivity === 'synthetic' &&
      new URL(dataset.inputManifest).host === new URL(ref.uri).host,
    'This monthly demonstration requires the registered synthetic publisher boundary.',
    403,
  )
  const { settings } = merge(profile, binding, { model: q.model, environment: q.environment })
  // The same approved project, identities and input bucket must cover both
  // publications. Never accept an object address from a request body.
  checkSettings(ctx, settings, dataset, pipeline)
  checkSettings(ctx, settings, { ...dataset, inputManifest: ref.uri }, pipeline)
  return { ref, settings }
}

export function readMonthly(raw: Buffer, ref: MonthlyRef): MonthlyReport {
  ensure(raw.length <= MAX_REPORT, 'The monthly report exceeds 512 KiB.', 413)
  ensure(
    createHash('sha256').update(raw).digest('hex') === ref.sha256,
    'Monthly report SHA-256 mismatch. Restore the registered generation.',
    409,
  )
  let decoded: unknown
  try {
    decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  } catch {
    throw new Problem('The monthly report must be a UTF-8 JSON document.', 422)
  }
  const result = monthlyReport.safeParse(decoded)
  ensure(result.success, 'Invalid aggregate report. Check the monthly encounters v1 contract.')
  const report = result.data
  ensure(
    report.environment === ref.environment &&
      report.months[0].month === report.reference &&
      ref.uri.includes('/through-' + report.months.at(-1)!.month + '.json#') &&
      report.limits.watch < report.limits.drift,
    'The report does not match the registered delivery or reference month.',
  )
  for (const [index, m] of report.months.entries()) {
    if (index > 0) {
      const previous = new Date(report.months[index - 1].month + '-01T00:00:00Z')
      previous.setUTCMonth(previous.getUTCMonth() + 1)
      ensure(
        m.month === previous.toISOString().slice(0, 7),
        'Monthly delivery dates must be consecutive and ordered.',
      )
    }
    ensure(
      m.activePatients <= m.files.patients.rows &&
        m.activePatients <= m.files.encounters.rows &&
        Object.values(m.visits).reduce((sum, v) => sum + v, 0) === m.files.encounters.rows &&
        Object.values(m.checks).every((check) => check.count <= check.rows),
      'Monthly counts disagree with their denominators.',
    )
  }
  return report
}

export async function fetchMonthly(ref: MonthlyRef, token: string, call: typeof google = google) {
  const url = new URL(ref.uri)
  const pin = url.hash.slice(1)
  const response = await call(
    token,
    'https://storage.googleapis.com/storage/v1/b/' +
      url.host +
      '/o/' +
      encodeURIComponent(url.pathname.slice(1)) +
      '?alt=media&generation=' +
      pin +
      '&ifGenerationMatch=' +
      pin,
  )
  ensure(
    response.status !== 403 && response.status !== 401,
    'The evaluator cannot access the registered monthly report.',
    403,
  )
  ensure(response.status !== 404, 'The registered monthly report generation is unavailable.', 404)
  ensure(
    response.ok || response.status === 412,
    'Cloud Storage could not return the monthly report. Retry this read.',
    502,
  )
  ensure(
    response.status !== 412 && response.headers.get('x-goog-generation') === pin,
    'Monthly report generation mismatch. Check the publisher pin.',
    409,
  )
  ensure(
    response.body && response.headers.get('content-type')?.split(';')[0].trim() === 'application/json',
    'The registered monthly report must be a JSON document.',
    422,
  )
  const chunks: Buffer[] = []
  let size = 0
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      ensure(size <= MAX_REPORT, 'The monthly report exceeds 512 KiB.', 413)
      chunks.push(Buffer.from(value))
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return readMonthly(Buffer.concat(chunks), ref)
}

export async function inspectMonthly(ctx: Context, actor: Principal, body: unknown) {
  const { ref, settings } = await registeredReport(ctx, actor, body)
  const token = await access(ctx, settings.evaluator)
  ensure(token, 'The cloud evaluator is required.')
  const report = await fetchMonthly(ref, token)
  await ctx.store.transaction((tx) =>
    tx.put(
      'audit',
      uid(),
      { id: ref.id, sha256: ref.sha256, at: now() },
      { model: ref.model, environment: ref.environment, actor: actor.id, action: 'inspect-monthly-report' },
    ),
  )
  return report
}
