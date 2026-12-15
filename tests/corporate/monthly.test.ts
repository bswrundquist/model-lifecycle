import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { Context } from '../../server/workbench/core'
import { fetchMonthly, readMonthly, registeredReport } from '../../server/workbench/monthly'
import { monthlyRefs, monthlyReport } from '../../server/workbench/monthlyContract'
import { authorizeExport } from '../../server/workbench/exports'
import {
  changeFromPrevious,
  checkLabels,
  fileUri,
  keysOf,
  signalLabels,
  signalState,
  tableLabels,
} from '../../src/monthlyReports'
import { href, parseHash } from '../../src/workbench/navigation'
import { findRecords } from '../../src/workbench/searchIndex'
import type { State } from '../../src/corporate'

const generation = '18446744073709551615'
const digest = (raw: Buffer) => createHash('sha256').update(raw).digest('hex')
const month = (month: string) => ({
  month,
  activePatients: 3,
  visits: { emergency: 1, inpatient: 0, outpatient: 3 },
  files: Object.fromEntries(
    keysOf(tableLabels).map((k) => [k, { generation, rows: 4, size: 200, sha256: 'b'.repeat(64) }]),
  ),
  checks: Object.fromEntries(keysOf(checkLabels).map((k) => [k, { count: 0, rows: 4 }])),
  psi: Object.fromEntries(keysOf(signalLabels).map((k) => [k, 0])),
})
const report = {
  schemaVersion: 1,
  kind: 'monthly-encounters',
  environment: 'dev',
  sensitivity: 'synthetic',
  reference: '2025-12',
  publisher: 'Synthetic test publisher',
  limits: { watch: 0.1, drift: 0.25, quality: 0.01, volume: 0.25 },
  months: [month('2025-12'), month('2026-01'), month('2026-02')],
}
const raw = Buffer.from(JSON.stringify(report))
const ref = {
  id: 'encounters',
  environment: 'dev',
  model: 'admission',
  dataProject: 'data-project',
  sha256: digest(raw),
  uri: 'gs://feed-bucket/approved/synthetic/dev/encounters-v1/through-2026-02.json#' + generation,
}
const request = { id: ref.id, environment: ref.environment, model: ref.model, sha256: ref.sha256 }

test('registration verifies model scope, synthetic Dev destination and a single pinned object', async () => {
  assert.equal(monthlyRefs.parse([ref]).length, 1)
  for (const invalid of [
    [ref, ref],
    [{ ...ref, environment: 'prod' }],
    [{ ...ref, uri: ref.uri.split('#')[0] }],
    [{ ...ref, uri: ref.uri.replace(generation, '0') }],
    [{ ...ref, uri: ref.uri + '?token=secret' }],
    [{ ...ref, uri: ref.uri.replace('approved', '../other') }],
  ]) {
    assert.equal(monthlyRefs.safeParse(invalid).success, false)
  }
  const ctx = { mode: 'cloud', monthlyReports: [ref] } as Context
  const admin = { id: 'admin', roles: [{ model: '*', environment: '*', role: 'administrator' as const }] }
  const viewer = {
    id: 'other',
    roles: [{ model: 'other-model', environment: 'dev', role: 'viewer' as const }],
  }
  await assert.rejects(registeredReport(ctx, viewer, request), /Permission denied/)
  await assert.rejects(
    authorizeExport(ctx, viewer, { ...request, type: 'monthly-report', action: 'copy' }),
    /Permission denied/,
  )
  await assert.rejects(registeredReport(ctx, admin, { ...request, environment: 'qa' }), /unavailable/)
  await assert.rejects(registeredReport(ctx, admin, { ...request, sha256: '0'.repeat(64) }), /changed/)
  await assert.rejects(
    registeredReport(ctx, admin, { ...request, uri: 'gs://other/file#123' }),
    /Unrecognized key/,
  )
})

test('GCS requests pin generation twice and report separate missing, denied, transient, altered and oversize outcomes', async () => {
  const response = (text: string, gen = generation, status = 200, type = 'application/json') =>
    new Response(text, { status, headers: { 'x-goog-generation': gen, 'content-type': type } })
  const result = await fetchMonthly(ref, 'evaluator', async (token, url) => {
    assert.equal(token, 'evaluator')
    const u = new URL(url)
    assert.equal(u.origin, 'https://storage.googleapis.com')
    assert.equal(u.searchParams.get('generation'), generation)
    assert.equal(u.searchParams.get('ifGenerationMatch'), generation)
    assert.equal(u.searchParams.get('alt'), 'media')
    assert.ok(u.pathname.includes('approved%2Fsynthetic%2Fdev%2F'))
    return response(raw.toString())
  })
  assert.equal(result.months.length, 3)
  assert.equal(
    fileUri(ref, result.months[1], 'labs'),
    'gs://feed-bucket/approved/synthetic/dev/encounters-v1/month=2026-01/labs.parquet#' + generation,
  )
  for (const [r, pattern] of [
    [response('No access', generation, 403), /cannot access/],
    [response('missing', generation, 404), /unavailable/],
    [response('gone', generation, 412), /generation mismatch/],
    [response('temporary', generation, 503), /Retry this read/],
    [response(raw.toString(), '1'), /generation mismatch/],
    [response('altered'), /SHA-256 mismatch/],
    [response('x'.repeat(524289)), /512 KiB/],
    [response('bad', generation, 200, 'text/html'), /JSON document/],
  ] as const)
    await assert.rejects(
      fetchMonthly(ref, 'evaluator', async () => r),
      pattern,
    )
})

test('only aggregate fields, consecutive months, matched counts and a registered final month can reach the browser', () => {
  const check = (value: unknown) => {
    const bytes = Buffer.from(JSON.stringify(value))
    return readMonthly(bytes, { ...ref, sha256: digest(bytes) })
  }
  assert.deepEqual(check(report), report)
  assert.throws(() => check({ ...report, patient_id: 'synthetic' }), /aggregate report/)
  assert.throws(() => check({ ...report, months: [report.months[0], report.months[2]] }), /consecutive/)
  assert.throws(() => check({ ...report, months: [report.months[0]] }), /registered delivery/)
  assert.throws(
    () =>
      check({
        ...report,
        months: [...report.months.slice(0, 2), { ...month('2026-02'), activePatients: 6 }],
      }),
    /counts/,
  )
  assert.equal(
    monthlyReport.safeParse({ ...report, months: [{ ...month('2025-12'), psi: {} }] }).success,
    false,
  )
  const invalid = Buffer.from('{"broken":')
  assert.throws(() => readMonthly(invalid, { ...ref, sha256: digest(invalid) }), /UTF-8 JSON/)
})

test('monthly navigation preserves scope, zero has no division and PSI boundaries are inclusive', () => {
  const url = href('source', {
    model: ref.model,
    environment: ref.environment,
    id: ref.id,
    filter: 'monthly',
    month: '2026-02',
    feed: 'labs',
  })
  const parsed = parseHash(url)
  assert.equal(parsed.month, '2026-02')
  assert.equal(parsed.feed, 'labs')
  assert.equal(href(parsed.page, parsed), url)
  assert.equal(changeFromPrevious(0, 0), null)
  assert.equal(changeFromPrevious(1), null)
  assert.equal(changeFromPrevious(3, 4), -0.25)
  assert.deepEqual(
    [0.0999, 0.1, 0.2499, 0.25].map((v) => signalState(v, report.limits)),
    ['Stable', 'Watch', 'Watch', 'Drift'],
  )
})

test('Find links to monthly reports only in the active scope', () => {
  const state = {
    models: [],
    runs: [],
    datasets: [],
    pipelines: [],
    monthlyReports: [ref],
  } as unknown as State
  const scope = { model: ref.model, environment: ref.environment }
  const result = findRecords(state, scope, 'DRIFT')
  assert.equal(result.length, 1)
  assert.equal(result[0].url, href('source', { ...scope, filter: 'monthly' }))
  assert.deepEqual(findRecords(state, { ...scope, environment: 'qa' }, 'monthly'), [])
  assert.deepEqual(findRecords(state, { ...scope, model: 'other' }, 'monthly'), [])
  assert.deepEqual(findRecords({ ...state, monthlyReports: [] }, scope, 'monitoring'), [])
})
