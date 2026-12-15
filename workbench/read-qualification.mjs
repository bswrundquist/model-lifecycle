// Read one completed Cloud Build run. Never copy full cloud logs into evidence.
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { safeData } from '../server/workbench/core.ts'

const { application } = JSON.parse(
  await readFile(new URL('../infra/workbench/central.tfvars.json', import.meta.url), 'utf8'),
)
const { project, region } = application
const id = z.uuid().parse(process.argv[2])
const gcloud = (...args) =>
  JSON.parse(
    execFileSync('gcloud', [...args, '--project=' + project, '--format=json'], {
      timeout: 60000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
    }),
  )
const build = gcloud('builds', 'describe', id, '--region=' + region)
const pins = build.substitutions
const browserOnly = process.argv[3] === '--browser'
assert.equal(build.id, id)
assert.equal(pins._SUITE, browserOnly ? 'browser' : 'all', 'Use --browser only for a browser-only build.')
assert.equal(build.status, 'SUCCESS', 'Report requires a successful build. Inspect the steps first.')
assert.deepEqual(
  build.steps.map((s) => [s.id, s.status]),
  ['build-test-image', 'browser', 'api'].map((s) => [s, 'SUCCESS']),
)
const readLogs = () =>
  gcloud(
    'logging',
    'read',
    'resource.type="build" AND resource.labels.build_id="' +
      id +
      '" AND timestamp>="' +
      build.startTime +
      '" AND (textPayload:"Step #1" OR textPayload:"Step #2")',
    '--limit=500',
    '--order=asc',
  ).map((r) => r.textPayload ?? '')
const browser = 'Step #1 - "browser": '
const api = 'Step #2 - "api": '
// Cloud Build can report success before Cloud Logging has indexed the
// end of either test step. Retry only the read, never the build.
function receivedSummaries(rows) {
  const ready =
    ['browser ', 'downloads ', 'cancellation '].every((name) =>
      rows.some((line) => line.startsWith(browser + name)),
    ) && rows.some((line) => line.startsWith(browser) && line.includes('2 passed ('))
  if (!ready || browserOnly) return ready
  const summary = rows.find((line) => line.startsWith(api + 'Synthetic acceptance '))
  if (!summary) return false
  const count = Number(summary.slice((api + 'Synthetic acceptance ').length).split(' ')[2])
  return rows.filter((line) => line.startsWith(api + 'Synthetic outcome ')).length >= count
}
let logs = readLogs()
for (const ms of [3000, 6000, 12000, 20000]) {
  if (receivedSummaries(logs)) break
  console.error('Waiting for the successful build’s test summaries in Cloud Logging.')
  await delay(ms)
  logs = readLogs()
}
function one(prefix) {
  const rows = logs.filter((s) => s.startsWith(prefix))
  assert.equal(rows.length, 1, 'Expected one record for ' + prefix + '. Retry this read if logs are delayed.')
  return rows[0].slice(prefix.length)
}
const runId = z.string().regex(/^run-[a-f0-9-]{36}$/)
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const commit = z.string().regex(/^[0-9a-f]{40}$/)
const code = z.string().regex(/^[a-z0-9_ -]{1,64}$/)
const result = z.object({
  id: runId,
  environment: z.enum(['dev', 'qa', 'prod']),
  source: runId.optional(),
  execution: code,
  card: code,
  handoff: z.boolean(),
  revision: z.int().optional(),
  retryOf: runId.optional(),
  artifactCount: z.int().optional(),
  cardSha256: digest.optional(),
  outcomes: z.array(code).optional(),
  comparison: code,
  approvals: z.array(code),
})
const complete = z.object({
  id: runId,
  operation: z.string().regex(/^op-[a-f0-9-]{36}$/),
  model: code,
  environment: code,
  source: runId.optional(),
  execution: code,
  ingestion: code,
  evaluation: code,
  score: z.number().nullable().optional(),
  metric: code.optional(),
  comparisons: z.array(code).optional(),
  parity: z.boolean().optional(),
  card: code,
  config: digest,
  template: digest,
  rows: z.int().optional(),
  version: z
    .string()
    .regex(/^(centroid-)?[0-9a-f]{64}$/)
    .optional(),
  timingSamples: z.array(runId).optional(),
  cardSha: digest.optional(),
  handoff: digest.optional(),
})
const clean = z.object({ pending: z.literal(0), quarantined: z.literal(0) })
const noErrors = z.array(z.never()).length(0)
const json = (name) => JSON.parse(one(browser + name + ' '))
function apiReport() {
  const [passId, restart, count, sync] = one(api + 'Synthetic acceptance ').split(' ')
  const prefix = api + 'Synthetic outcome '
  const outcomes = logs
    .filter((s) => s.startsWith(prefix))
    .map((s) => complete.parse(JSON.parse(s.slice(prefix.length))))
  assert.equal(
    outcomes.length,
    Number(count),
    'Incomplete outcome log. Retry the read without starting a build.',
  )
  return {
    passId: z.uuid().parse(passId),
    restart: runId.parse(restart),
    catalog: clean.parse(JSON.parse(sync)),
    runs: outcomes.sort((a, b) => a.id.localeCompare(b.id)),
  }
}
assert.ok(logs.some((s) => s.startsWith(browser) && s.includes('2 passed (')))
const report = {
  schemaVersion: 1,
  scope: 'Cloud Build, network-isolated synthetic fits with SQLite and simulated Vertex and GCS',
  project,
  region,
  build: id,
  status: build.status,
  startTime: build.startTime,
  finishTime: build.finishTime,
  healthpipe: commit.parse(pins._PIN),
  legacy: commit.parse(pins._LEGACY),
  graph: digest.parse(pins._GRAPH),
  browser: {
    passed: 2,
    ...z
      .object({
        mode: z.literal('local'),
        createdAt: z.iso.datetime(),
        browser: z.string().regex(/^[0-9.]+$/),
        runs: z.array(result),
        catalog: clean,
        errors: noErrors,
      })
      .parse(json('browser')),
    downloads: z.object({ run: runId, validated: z.array(code) }).parse(json('downloads')),
    cancellation: z
      .object({ run: runId, states: z.array(code), catalog: clean, errors: noErrors })
      .parse(json('cancellation')),
  },
  ...(browserOnly ? { suite: 'browser' } : { api: apiReport() }),
}
safeData(report)
console.log(JSON.stringify(report, null, 2))
