import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ZodError } from 'zod'
import { describeIssues, recordRelease, ReleaseReportError } from '../server/releaseConsumer'
import { placeImportedHandoffs, stripUnverifiedHandoffResults, trustReceipt } from '../server/workspace'
import { projectHandoffs } from '../src/domain/environments'
import { makeSeed } from '../src/domain/seed'
import type { EnvironmentHandoff, ReleaseRecord } from '../src/domain/environments'

process.env.ML_WORKSPACE_DB = join(mkdtempSync(join(tmpdir(), 'release-server-')), 'workspace.sqlite')

test('a malformed release report names its fields, while a malformed handoff keeps its own validation error', () => {
  assert.throws(() => recordRelease({ serving_ref: 'x' }), (e) => e instanceof ReleaseReportError && /Send handoff, serving_ref and released_by: .*handoff/.test(e.message))
  assert.throws(
    () => recordRelease({ handoff: { handoff_id: 'missing' }, serving_ref: 'endpoints/1', released_by: 'ci' }),
    (e) => e instanceof ZodError && !/Send handoff/.test(e.message),
  )
  // The server answers with the issues on one line rather than Zod's JSON.
  assert.throws(
    () => recordRelease({ handoff: { handoff_id: 'missing' }, serving_ref: 'endpoints/1', released_by: 'ci' }),
    (e) => {
      const line = describeIssues(e as ZodError)
      return line.length > 0 && !line.trimStart().startsWith('[') && !line.includes('\n')
    },
  )
})

test('imported history keeps its handoffs but drops results this server did not record', () => {
  const db = makeSeed()
  db.environmentHandoffs = []
  const handoff = { id: 'import-1', projectId: db.projects[0].id, stage: 'prod' } as EnvironmentHandoff
  const release: ReleaseRecord = { releasedAt: '2026-12-01T00:00:00Z', servingRef: 'forged', releasedBy: 'nobody', mode: 'live' }
  const evaluation = { outcome: 'passed' } as EnvironmentHandoff['evaluation']
  const imported = (h: Partial<EnvironmentHandoff>) => ({ ...db, environmentHandoffs: [{ ...handoff, ...h }] })

  const plain = imported({})
  assert.deepEqual(stripUnverifiedHandoffResults(db, plain), [])
  assert.deepEqual(plain.environmentHandoffs[0], handoff)

  const forged = imported({ release })
  assert.deepEqual(stripUnverifiedHandoffResults(db, forged), ['import-1'])
  assert.equal(forged.environmentHandoffs[0].release, undefined)
  assert.equal(forged.environmentHandoffs.length, 1)

  // A release rests on its evaluation, so an unrecorded evaluation takes a recorded release with it.
  trustReceipt('environment-release:import-1', release)
  const unevaluated = imported({ evaluation, release })
  assert.deepEqual(stripUnverifiedHandoffResults(db, unevaluated), ['import-1'])
  assert.equal(unevaluated.environmentHandoffs[0].evaluation, undefined)
  assert.equal(unevaluated.environmentHandoffs[0].release, undefined)

  const recorded = imported({ release })
  assert.deepEqual(stripUnverifiedHandoffResults(db, recorded), [])
  assert.deepEqual(recorded.environmentHandoffs[0].release, release)

  // A legacy QA check cannot be verified, so an import does not carry it in.
  const legacy = imported({ qaEvidence: { outcome: 'passed', source: 'reported', reference: 'r', notes: '', recorded_at: '2026-01-01T00:00:00Z' } })
  assert.deepEqual(stripUnverifiedHandoffResults(db, legacy), ['import-1'])
  assert.equal(legacy.environmentHandoffs[0].qaEvidence, undefined)

  // Handoffs already in the shared history are checked by the regular update rules instead.
  const known = imported({ release: { ...release, servingRef: 'other' } })
  assert.deepEqual(stripUnverifiedHandoffResults({ ...db, environmentHandoffs: [handoff] }, known), [])
})

test('imported handoffs are placed by date, and one that lost results never becomes the latest', () => {
  const db = makeSeed()
  const projectId = db.projects[0].id
  const at = (id: string, day: number) => ({ id, projectId, stage: 'prod', createdAt: Date.UTC(2026, 10, day) }) as EnvironmentHandoff
  // The server's own handoffs, in the order it appended them. Their times are not used to reorder them.
  db.environmentHandoffs = [at('server-1', 10), at('server-2', 5)]
  const next = { ...db, environmentHandoffs: [...db.environmentHandoffs, at('older', 7), at('newest', 20), at('forged', 30)] }
  placeImportedHandoffs(db, next, ['forged'])
  assert.deepEqual(next.environmentHandoffs.map((h) => h.id), ['forged', 'older', 'server-1', 'server-2', 'newest'])
  assert.equal(projectHandoffs(next, projectId)[0].id, 'newest')

  // An import older than everything here leaves the server's latest handoff in place.
  const old = { ...db, environmentHandoffs: [...db.environmentHandoffs, at('ancient', 1)] }
  placeImportedHandoffs(db, old, [])
  assert.equal(projectHandoffs(old, projectId)[0].id, 'server-2')
})
