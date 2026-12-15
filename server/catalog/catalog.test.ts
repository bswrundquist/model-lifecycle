import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import type { BigQuery } from '@google-cloud/bigquery'
import { createStore, type CloudConfig, type Store, type StoreConfig } from './index'
import { bigQueryCatalog } from './cloud'
import { eventJson, sha256 } from './common'
import { changes, journalKind } from './changes'

const cloud: CloudConfig = {
  kind: 'cloud', project: 'demo-lifecycle', catalogProject: 'demo-catalog',
  dataset: 'lifecycle', location: 'us-central1', queryProject: 'demo-query',
}
const scope = { model: 'risk', environment: 'qa' }

async function fixture(work: (store: Store, file: string, config: StoreConfig) => Promise<void>, metadata?: StoreConfig['metadata']) {
  const folder = mkdtempSync(join(tmpdir(), 'catalog-'))
  const path = join(folder, 'ops.sqlite')
  const config: StoreConfig = { kind: 'sqlite', path, metadata }
  const store = createStore(config)
  try {
    await work(store, path, config)
  } finally {
    await store.close()
    rmSync(folder, { recursive: true })
  }
}

async function authorityContract(first: Store, second: Store) {
  assert.deepEqual(await first.diagnostics(), { pending: 0, quarantined: 0, oldestPendingAt: null })
  const initial = await changes(first)
  const model = randomUUID()
  const id = model + '/arbitrary:雪'
  const meta = { model, environment: 'qa' }
  const compareAndSet = (store: Store, winner: string) => store.transaction(async (tx) => {
    const incumbent = await tx.get<{ revision: number }>('champion', id)
    if (incumbent) throw Error('stale champion revision')
    tx.put('champion', id, { id, revision: 1, winner }, meta)
    tx.put('audit', id, { winner }, meta)
    assert.equal((await tx.get<{winner: string}>('champion', id))!.winner, winner)
  })
  const attempts = await Promise.allSettled([compareAndSet(first, 'a'), compareAndSet(second, 'b')])
  assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1)
  const failure = attempts.find((r) => r.status === 'rejected')
  assert.match(failure!.reason.message, /stale champion revision/)
  const row = await first.get<{ revision: number; winner: string }>('champion', id)
  assert.equal(row!.revision, 1)
  assert.deepEqual(await second.get('audit', id), { winner: row!.winner })
  assert.deepEqual(await first.pending(meta), { pending: 2, quarantined: 0 })
  const decision = await changes(second, initial.cursor)
  assert.deepEqual(decision.changed!.map(h => [h.kind, h.id]), [['champion', id]])
  const diagnostic = await first.diagnostics()
  assert.equal(diagnostic.pending, 2)
  assert.equal(new Date(diagnostic.oldestPendingAt!).toISOString(), diagnostic.oldestPendingAt)
  await assert.rejects(first.transaction((tx) => {
    tx.put('audit', id, { winner: 'invalid' })
    throw Error('rollback')
  }), /rollback/)
  assert.deepEqual(await second.get('audit', id), { winner: row!.winner })
  const eventId = 'immutable/' + id
  const replay = (value: string) => first.transaction((tx) => {
    tx.put('run', id, { id, value }, { ...meta, eventId })
  })
  await replay('same')
  const recorded = await changes(second, decision.cursor)
  assert.deepEqual(recorded.changed!.map(h => [h.kind, h.id]), [['run', id]])
  await replay('same')
  await assert.rejects(replay('different'), /quarantined/)
  assert.deepEqual(await changes(first, recorded.cursor), { cursor: recorded.cursor, changed: [] })
  assert.deepEqual(await second.diagnostics(), { ...diagnostic, pending: 3, quarantined: 1 })
  await assert.rejects(first.transaction(tx => tx.put(journalKind, '0', {})), /managed/)
  assert.deepEqual(await first.pending(meta), { pending: 3, quarantined: 1 })
  assert.deepEqual(await first.get('run', id), { id, value: 'same' })
  assert.deepEqual(await first.pending({ model, environment: 'prod' }), { pending: 0, quarantined: 0 })
  await first.transaction((tx) => {
    for (const suffix of ['a', 'b', 'c']) tx.put('run', id + suffix, { id: id + suffix }, { model, environment: 'prod' })
  })
  // Intersecting scopes must count each event once. Unrelated scopes add nothing.
  assert.deepEqual(await second.pending([meta, { model }, { environment: 'qa' }, { model: 'unknown' }]),
    { pending: 6, quarantined: 1 })
  assert.deepEqual(await second.pending([]), { pending: 0, quarantined: 0 })
  await assert.rejects(second.pending(Array(31).fill(meta)), /30 scopes/)
  const latest = await changes(first, recorded.cursor)
  assert.deepEqual(latest.changed!.map(h => h.id).sort(), ['a', 'b', 'c'].map(s => id + s))
  const page = await first.list<{id: string}>('run', { model, environment: 'prod', limit: 2 })
  assert.deepEqual(page, [{ id: id + 'a' }, { id: id + 'b' }])
  assert.deepEqual(await second.list('run', { model, cursor: page[1].id }), [{ id: id + 'c' }])
  assert.deepEqual(await first.list('run', { model, environment: 'dev' }), [])
  const queue = [
    { id: 'later', due: 110.5 }, { id: 'leased', due: 0, until: 115 }, { id: 'done', due: 0, done: true },
    { id: 'b', due: 100 }, { id: 'a', due: 100 }, { id: 'early', due: 0, until: 99 },
  ]
  await first.transaction((tx) => {
    for (const item of queue) tx.put('work', item.id, item, { project: false })
  })
  assert.deepEqual(await second.due(110), ['early', 'a', 'b'])
  assert.deepEqual(await second.due(110.5, 2), ['early', 'a'])
  await first.transaction((tx) => tx.put('work', 'early', { id: 'early', due: 0, done: true }, { project: false }))
  assert.deepEqual(await second.due(116), ['a', 'b', 'later', 'leased'])
  assert.deepEqual((await changes(second, latest.cursor)).changed, [])
  await first.transaction(tx => tx.put('model', model, { id: model }, { model }))
  assert.equal((await changes(second, latest.cursor)).changed, null)
  // Two clients commit work for different models at once. Sharing the refresh
  // index must not turn this into a global lock or lose a committed change.
  const before = await changes(second)
  const models = Array.from({ length: 20 }, (_, i) => ({ model: model + '-' + i, environment: 'qa' }))
  await Promise.all(models.map((s, i) => (i % 2 ? first : second).transaction(tx => {
    tx.put('run', s.model, { id: s.model, ...s }, s)
  })))
  const concurrent = await changes(first, before.cursor)
  assert.deepEqual(concurrent.changed!.map(h => h.id).sort(), models.map(m => m.model).sort())
  assert.deepEqual(await second.pending(models), { pending: 20, quarantined: 0 })
}

test('SQLite authority isolates scopes and accepts one concurrent revision across connections', async () => {
  await fixture(async (store, _file, config) => {
    const other = createStore(config)
    try { await authorityContract(store, other) } finally { await other.close() }
  })
})

test('Firestore authority has the same transaction, pagination and conflict semantics', {
  skip: !process.env.FIRESTORE_EMULATOR_HOST,
}, async () => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST!, /^127\.0\.0\.1:\d+$/)
  const first = createStore(cloud)
  const second = createStore(cloud)
  try {
    // No BigQuery calls in this test. Only the Firestore emulator is under test.
    await authorityContract(first, second)
  } finally {
    await Promise.all([first.close(), second.close()])
  }
})

test('restart after commit, lost acknowledgement, duplicate raw events and delayed revision', async () => {
  await fixture(async (observer, file, config) => {
    const writer = createStore(config)
    for (const value of ['first', 'second']) await writer.transaction((tx) => tx.put('champion', 'head', { value }, scope))
    await writer.close()
    assert.equal((await observer.history()).events.length, 0)
    const fault = new DatabaseSync(file)
    try {
      // Artificially postpone revision 1, then lose the ACK for 2.
      fault.exec("UPDATE wb_outbox_v1 SET status='postponed' WHERE rowid = 1")
      assert.equal((await observer.project()).projected, 1)
      fault.exec("UPDATE wb_outbox_v1 SET status='pending'; INSERT INTO wb_raw_v1 SELECT * FROM wb_raw_v1")
      const replay = await observer.project()
      assert.equal(replay.replayed, 1)
      assert.equal(replay.projected, 1)
      const current = await observer.history({ ...scope, current: true })
      assert.equal(current.events[0].revision, 2)
      assert.deepEqual(current.events[0].value, { value: 'second' })
      assert.equal((await observer.history({ ...scope })).events.length, 2)
      // Simulate loss of projected records after the ACK was stored.
      fault.exec('DELETE FROM wb_raw_v1 WHERE revision=1')
      const first = await observer.reconcile(1)
      const next = await observer.reconcile(1, first.cursor!)
      assert.equal(first.projected + next.projected, 1)
      assert.equal((await observer.history()).events.length, 2)
      assert.deepEqual(await observer.pending(), { pending: 0, quarantined: 0 })
      assert.equal((await observer.diagnostics()).oldestPendingAt, null)
      // A conflicting ingestion is never accepted as another revision or chosen by arrival.
      fault.exec(`INSERT INTO wb_raw_v1 SELECT event_id,'bad',committed_iso,kind,entity_id,revision,
                  model,environment,event_json FROM wb_raw_v1 WHERE revision=1`)
      assert.equal((await observer.reconcile()).quarantined, 1)
      assert.equal((await observer.pending(scope)).quarantined, 1)
      assert.equal((await observer.history()).events.length, 1)
      assert.deepEqual(await observer.get('champion', 'head'), { value: 'second' })
    } finally { fault.close() }
  })
})

test('bounded history pagination, exact Unicode and generation pins, configured suppression', async () => {
  await fixture(async (store) => {
    await store.transaction((tx) => {
      for (const id of ['a', 'b', 'c']) tx.put('metric', id, {
        id, name: 'Mañana · 評価', rows: id === 'a' ? 5 : 60,
        score: 0.8123456789123456, error: null, comment: 'restricted', generation: '18446744073709551615',
      }, scope)
    })
    await store.project()
    const first = await store.history({ kind: 'metric', ...scope, limit: 2 })
    const second = await store.history({ kind: 'metric', ...scope, limit: 2, cursor: first.cursor! })
    assert.equal(second.cursor, null)
    assert.equal(new Set([...first.events, ...second.events].map((e) => e.id)).size, 3)
    const allowed = await store.history({ id: 'b' })
    assert.deepEqual(allowed.events[0].value, {
      id: 'b', name: 'Mañana · 評価', rows: 60, score: 0.8123456789123456,
      error: null, comment: null, generation: '18446744073709551615',
    })
    assert.equal(JSON.stringify((await store.history({ id: 'a' })).events).includes('0.812'), false)
    await assert.rejects(store.history({ limit: 1001 }), /Limit/)
    assert.equal((await store.history({ model: 'other' })).events.length, 0)
    assert.equal((await store.history({ until: '2000-01-01' })).events.length, 0)
  }, { minGroupSize: 10 })
})

test('rejects unsafe numbers, signed URLs, raw rows, inline credentials and invalid catalogs before I/O', async () => {
  await fixture(async (store) => {
    for (const value of [
      { generation: 9223372036854775807 }, { score: NaN }, { accessToken: 'bad' }, { secret: 'bad' },
      { patientRows: [{ id: 1 }] }, { uri: 'gs://a/path?X-Goog-Signature=bad' },
      { rows: [{ patient_id: 'identifier', score: 0.1 }] }, { encounterId: 'observation' },
    ]) await assert.rejects(store.transaction((tx) => tx.put('run', 'bad', value)))
    assert.equal((await store.pending()).pending, 0)
    assert.throws(() => createStore({ ...cloud, dataset: 'd\`--' }), /Invalid BigQuery/)
  })
})

test('small negative groups, exclusions and pipeline comparators receive the same metadata treatment', async () => {
  await fixture(async (store) => {
    const report = {
      basis: { rows: 100, patients: 70, positives: 97, exclusions: { rare: 3, common: 15 } },
      dummy: { roc_auc: 0.5 }, metrics: { roc_auc: 0.875 }, internal: { roc_auc: 0.72 },
      undefinedReasons: { mcc: 'small numerator' }, config: { patient_id: 'patient_id' },
    }
    await store.transaction((tx) => tx.put('metric', 'test', report, scope))
    await store.project()
    const projected = (await store.history<typeof report>()).events[0].value
    assert.equal(projected.metrics, null)
    assert.equal(projected.dummy, null)
    assert.equal(projected.internal, null)
    assert.equal(projected.undefinedReasons, null)
    assert.deepEqual(projected.basis.exclusions, { rare: null, common: 15 })
    assert.deepEqual(await store.get('metric', 'test'), report)
    await assert.rejects(store.transaction((tx) => tx.put('metric', 'test', report, { ...scope, model: 'another' })), /scope/)
  }, { minGroupSize: 10 })
})

test('BigQuery transport binds filters and billing project independently and verifies the canonical payload', async () => {
  const event = {
    schemaVersion: 1 as const, eventId: 'unique', kind: 'run', id: 'test', revision: 1,
    ...scope, model: "'injection", actor: 'synthetic', action: 'train', committedAt: new Date().toISOString(), payloadHash: '', value: {},
  }
  event.payloadHash = sha256(eventJson(event))
  let payload: {event_json:string;payload_hash:string}[] = []
  const fake = {
    dataset(dataset: string, options: {projectId:string}) {
      assert.equal(dataset, cloud.dataset)
      assert.equal(options.projectId, cloud.catalogProject)
      return { table: () => ({ insert(rows: typeof payload) { payload = rows } }) }
    },
    query(options: { query: string; params: Record<string, unknown>; maximumBytesBilled: string; location: string }) {
      assert.equal(options.maximumBytesBilled, '1073741824')
      assert.equal(options.location, cloud.location)
      assert.ok(options.query.includes('demo-catalog.lifecycle.wb_canonical_v1'))
      assert.ok(options.query.includes('model = @model'))
      assert.ok(!options.query.includes('injection'))
      assert.equal(options.params.model, "'injection")
      assert.equal(options.params.bound, 8)
      return [payload]
    },
  }
  const catalog = bigQueryCatalog(cloud, fake as unknown as BigQuery)
  await catalog.append([event])
  const query = { model: "'injection", limit: 7 }
  assert.deepEqual((await catalog.history(query)).events[0], event)
  payload[0].event_json = '{}'
  await assert.rejects(catalog.history(query), /integrity/)
})
