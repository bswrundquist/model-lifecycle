import { z } from 'zod'
import { checkLabels, keysOf, signalLabels, tableLabels, visitLabels } from '../../src/monthlyReports'

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)
const id = z.string().regex(/^[a-z][a-z0-9-]{0,61}$/)
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const generation = z.string().regex(/^[1-9]\d{0,19}$/)
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const positive = count.positive()
const rate = z.number().positive().max(1)
export const monthlyRef = z.strictObject({
  id,
  model: id,
  environment: z.literal('dev'),
  dataProject: id,
  uri: z
    .string()
    .max(1024)
    .regex(
      /^gs:\/\/[a-z0-9.-]+\/(?:[a-zA-Z0-9_-]+\/)+synthetic\/dev\/encounters-v1\/through-\d{4}-(0[1-9]|1[0-2])\.json#[1-9]\d{0,19}$/,
    ),
  sha256: hash,
})
export const monthlyRefs = z
  .array(monthlyRef)
  .max(64)
  .refine(
    (items) =>
      new Set(items.map((r) => JSON.stringify([r.id, r.model, r.environment]))).size === items.length,
    'Duplicate monthly report scope.',
  )
const names = <T extends string>(keys: T[]) => z.enum(keys as [T, ...T[]])
const files = z.record(
  names(keysOf(tableLabels)),
  z.strictObject({ rows: positive, generation, size: positive, sha256: hash }),
)
export const monthlyReport = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal('monthly-encounters'),
  environment: z.literal('dev'),
  sensitivity: z.literal('synthetic'),
  publisher: z.literal('Synthetic test publisher'),
  reference: month,
  limits: z.strictObject({ watch: rate, drift: rate, quality: rate, volume: rate }),
  months: z
    .array(
      z.strictObject({
        month,
        files,
        activePatients: count,
        visits: z.record(names(keysOf(visitLabels)), count),
        checks: z.record(names(keysOf(checkLabels)), z.strictObject({ count, rows: positive })),
        psi: z.record(names(keysOf(signalLabels)), z.number().nonnegative()),
      }),
    )
    .min(1)
    .max(60),
})
export const monthlyExport = z.strictObject({
  registration: monthlyRef,
  report: monthlyReport,
  revision: hash,
})
