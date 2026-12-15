import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { createStore, type Page, type Store } from '../../server/catalog'
import { journalKind } from '../../server/catalog/changes'
import { dashboard } from '../../server/workbench/dashboard'
import type { Principal } from '../../server/workbench/auth'
import type { Context } from '../../server/workbench/core'
import { applyUpdate, dashboardPath } from '../../src/workbench/updates'

const viewer = (model = '*', environment = '*') => ({ model, environment, role: 'viewer' as const })
const actor: Principal = { id: 'test', roles: [viewer()] }
const model = (index: number) => 'model-' + index
// Exercise record transport and membership only. These rows have no synthetic
// scores, decisions or fitted outcomes. Real training runs in wb:browser.
const row = (index: number, attempt: number, environment = 'dev', pipeline = 'p') => ({
  model: model(index), environment, id: 'run-' + index + '-' + attempt, operationId: 'op-' + index + '-' + attempt,
  execution: 'queued', createdAt: new Date(1700000000000 + attempt * 1000 + index).toISOString(),
  resolved: { pipeline: { id: pipeline } },
})

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'wb-dashboard-'))
  const path = join(root, 'test.sqlite')
  const open = () => createStore({ kind: 'sqlite', path })
  const ctx: Context = {
    root, store: open(), mode: 'local', catalog: { project: 'test', queryProject: 'test', location: 'local', dataset: 'test' },
    healthpipe: root,
  }
  const other = open()
  t.after(async () => {
    await Promise.all([ctx.store.close(), other.close()])
    await rm(root, { recursive: true, force: true })
  })
  return { path, ctx, other, open }
}

function observe(store: Store) {
  const reads: { kind: string; records: number }[] = []
  const watched: Store = {
    ...store,
    async list<T>(kind: string, page?: Page) {
      const rows = await store.list<T>(kind, page)
      reads.push({ kind, records: rows.length })
      return rows
    },
    async get(kind, id) {
      reads.push({ kind, records: 1 })
      return store.get(kind, id)
    },
    async pending(scope) {
      reads.push({ kind: 'sync', records: Array.isArray(scope) ? scope.length : 1 })
      return store.pending(scope)
    },
  }
  return { watched, reads }
}

test('20 models and 1,000 runs load once, then refresh only changed IDs across processes and restarts', async t => {
  const { path, ctx, other, open } = await fixture(t)
  await other.transaction(tx => {
    tx.put('pipeline', 'p', { id: 'p' }, { project: false })
    for (let i = 0; i < 20; i++) {
      tx.put('model', model(i), { id: model(i) }, { model: model(i), project: false })
      for (const environment of ['dev', 'qa', 'prod']) {
        const id = model(i) + '--' + environment
        const b = { id, model: model(i), environment, profile: environment, pipeline: 'p' }
        tx.put('binding', id, b, { ...b, project: false })
      }
    }
  })
  for (let i = 0; i < 20; i++) await other.transaction(tx => {
    for (let j = 0; j < 50; j++) {
      const r = row(i, j)
      tx.put('run', r.id, r, { model: r.model, environment: r.environment, project: false })
    }
  })
  // Existing pre-upgrade databases have all the records and no journal.
  const db = new DatabaseSync(path)
  db.prepare('DELETE FROM wb_entities_v1 WHERE kind=?').run(journalKind)
  db.close()
  const { watched, reads } = observe(ctx.store)
  const initial = await dashboard({ ...ctx, store: watched }, actor)
  assert.ok(!initial.partial)
  assert.equal(initial.models.length, 20)
  assert.equal(initial.bindings.length, 60)
  assert.equal(initial.runs.length, 1000)
  assert.equal(reads.filter(r => r.kind === 'run').reduce((n, r) => n + r.records, 0), 1000)
  const loaded = applyUpdate(undefined, initial)
  assert.match(dashboardPath(loaded), /^state\?since=/)
  reads.length = 0
  const idle = await dashboard({ ...ctx, store: watched }, actor, loaded.cursor)
  assert.ok(idle.partial)
  assert.equal(idle.runs.length, 0)
  assert.deepEqual(reads.map(r => r.kind), [journalKind, 'sync'])
  assert.equal(applyUpdate(loaded, idle).runs, loaded.runs)

  await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? ctx.store : other).transaction(tx => {
    const r = row(i, 49)
    tx.put('run', r.id, { ...r, execution: 'running', error: 'clears' }, r)
  })))
  await ctx.store.close()
  ctx.store = open()
  const after = observe(ctx.store)
  const updated = await dashboard({ ...ctx, store: after.watched }, actor, idle.cursor)
  assert.ok(updated.partial)
  assert.equal(updated.runs.length, 20)
  assert.equal(after.reads.filter(r => r.kind === 'run').length, 20)
  assert.ok(after.reads[0].records <= 4)
  assert.equal(updated.sync.pending, 20)
  const active = applyUpdate(loaded, updated)
  assert.equal(active.runs.length, 1000)
  assert.equal(active.runs.filter(r => r.execution === 'running').length, 20)
  assert.equal(active.runs[0].id, row(19, 49).id)
  assert.equal(JSON.stringify(updated).includes('model-0--qa'), false)
  const one = row(5, 49)
  await other.transaction(tx => tx.put('run', one.id, { ...one, execution: 'cancel requested' }, one))
  await other.transaction(tx => tx.put('run', one.id, { ...one, execution: 'cancelled' }, one))
  after.reads.length = 0
  const delta = await dashboard({ ...ctx, store: after.watched }, actor, active.cursor)
  assert.ok(delta.partial)
  assert.equal(delta.runs.length, 1)
  assert.deepEqual(after.reads.map(r => r.kind), [journalKind, 'run', 'sync'])
  const latest = applyUpdate(active, delta)
  assert.equal(latest.runs.find(r => r.id === one.id)?.error, undefined)
  assert.equal(latest.runs.find(r => r.id === one.id)?.execution, 'cancelled')
  assert.deepEqual(applyUpdate(latest, delta), latest)

  await other.project()
  after.reads.length = 0
  const synced = await dashboard({ ...ctx, store: after.watched }, actor, latest.cursor)
  assert.deepEqual(after.reads.map(r => r.kind), [journalKind, 'sync'])
  assert.ok(synced.partial)
  assert.equal(synced.cursor, latest.cursor)
  assert.equal(synced.sync.pending, 0)
  assert.equal(synced.runs.length, 0)
  assert.equal(applyUpdate(latest, synced).sync.pending, 0)
  const bytes = (x: object) => Buffer.byteLength(JSON.stringify(x))
  t.diagnostic(JSON.stringify({
    models: 20, bindings: 60, initialRuns: 1000, activeRuns: 20, changedRuns: 1,
    responseBytes: { initial: bytes(initial), active: bytes(updated), one: bytes(delta), idle: bytes(synced) },
    idleRunReads: after.reads.filter(r => r.kind === 'run').length, idleJournalRecords: after.reads[0].records,
  }))
})

test('scoped refresh rejects stale access, handles grant overlap and includes only authorized integrations and revisions', async t => {
  const { ctx, other } = await fixture(t)
  const a: Principal = { id: 'analyst', roles: [viewer(model(1)), viewer('*', 'dev'), viewer(model(1), 'dev')] }
  await other.transaction(tx => {
    for (const id of ['q', 'hidden']) tx.put('pipeline', id, { id })
  })
  const start = await dashboard(ctx, a)
  assert.ok(!start.partial)
  assert.equal(start.pipelines.length, 0)
  const mine = row(1, 0, 'dev', 'q')
  const hidden = row(2, 0, 'prod', 'hidden')
  const selected = { model: mine.model, environment: 'dev', id: 'model-1--dev', runId: mine.id, revision: 1 }
  await other.transaction(tx => {
    tx.put('run', mine.id, mine, mine)
    tx.put('run', hidden.id, hidden, hidden)
    tx.put('champion', selected.id, selected, selected)
  })
  const { watched, reads } = observe(ctx.store)
  const update = await dashboard({ ...ctx, store: watched }, a, start.cursor)
  assert.ok(update.partial)
  assert.deepEqual(update.runs, [mine])
  assert.deepEqual(update.champions, [selected])
  assert.deepEqual(update.pipelines, [{ id: 'q' }])
  assert.equal(update.sync.pending, 2)
  assert.equal(reads.filter(r => r.kind === 'run').length, 1)
  assert.equal(JSON.stringify(update).includes('hidden'), false)
  const merged = applyUpdate(start, update)
  assert.deepEqual(merged, await dashboard(ctx, a))
  const revoked = await dashboard(ctx, { ...a, roles: [viewer(model(2), 'prod')] }, merged.cursor)
  assert.ok(!revoked.partial)
  const clean = applyUpdate(merged, revoked)
  assert.deepEqual(clean.runs, [hidden])
  assert.deepEqual(clean.champions, [])
  assert.equal(clean.sync.pending, 1)
  assert.ok(!(await dashboard(ctx, { ...a, id: 'changed' }, merged.cursor)).partial)
  assert.ok(!(await dashboard(ctx, a, 'invalid')).partial)
  const many = { id: 'many', roles: Array.from({ length: 20 }, (_, i) =>
    ['dev', 'qa', 'prod'].map(e => viewer(model(i), e))).flat() }
  const first = await dashboard(ctx, many)
  reads.length = 0
  const next = await dashboard({ ...ctx, store: watched }, many, first.cursor)
  assert.deepEqual(reads.filter(r => r.kind === 'sync').map(r => r.records), [30, 30])
  assert.equal(next.sync.pending, 3)
})

test('bookmark before snapshot avoids lost writes, invalidates on configuration changes and expires on rollover', async t => {
  const { ctx, other } = await fixture(t)
  const r = row(1, 1)
  let injected = false
  const duringRead: Store = { ...ctx.store, async list<T>(kind: string, page?: Page) {
    const rows = await ctx.store.list<T>(kind, page)
    if (kind === 'run' && !injected) {
      injected = true
      await other.transaction(tx => tx.put('run', r.id, r, r))
    }
    return rows
  } }
  const before = await dashboard({ ...ctx, store: duringRead }, actor)
  assert.equal(before.runs.length, 0)
  const caught = await dashboard(ctx, actor, before.cursor)
  assert.ok(caught.partial)
  assert.deepEqual(caught.runs, [r])
  await other.transaction(tx => tx.put('model', r.model, { id: r.model, revision: 2 }, r))
  const refreshed = await dashboard(ctx, actor, caught.cursor)
  assert.ok(!refreshed.partial)
  assert.equal(refreshed.models[0].revision, 2)
  for (let i = 0; i < 65; i++) await other.transaction(tx =>
    tx.put('run', r.id, { ...r, attempt: i }, { model: r.model, environment: 'dev', project: false }))
  const expired = await dashboard(ctx, actor, refreshed.cursor)
  assert.ok(!expired.partial)
  assert.equal(expired.runs[0].attempt, 64)
  assert.ok((await dashboard(ctx, actor, expired.cursor)).partial)
})
