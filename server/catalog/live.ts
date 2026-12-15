// Real Firestore and BigQuery test. Use an isolated synthetic catalog with no
// other active writers. It leaves evidence, including one intentional conflict.
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { BigQuery } from '@google-cloud/bigquery'
import { bigQueryCatalog } from './cloud'
import { eventJson, sha256 } from './common'
import { createStore, type StoreConfig, type Store } from './index'

const config: StoreConfig = JSON.parse(process.env.WB_STORE ?? '{}')
if (config.kind !== 'cloud' || !config.database || process.env.FIRESTORE_EMULATOR_HOST || process.env.BIGQUERY_EMULATOR_HOST) {
  throw Error('Supply a real, isolated test authority and catalog in WB_STORE.')
}
const target = config.project + '/' + config.database + ':' + config.catalogProject + '.' + config.dataset
if (process.env.WB_CATALOG_TEST_TARGET !== target) {
  throw Error('WB_CATALOG_TEST_TARGET must identify this exact disposable Firestore database and BigQuery dataset.')
}
const model = 'synthetic-' + randomUUID()
const scope = { model, environment: 'test', actor: 'synthetic-test' }
const head = model + '--test'
const eventId = 'test-' + model
const run1 = model + '-first'
const run2 = model + '-second'
const generation = '18446744073709551615'
const first = createStore(config)
try {
  assert.equal((await first.pending()).pending, 0, 'Use a dedicated empty test queue without active coordinators.')
  await first.transaction((tx) => {
    tx.put('champion', head, { id: head, revision: 1, runId: run1 }, scope)
    tx.put('audit', model, { generation, synthetic: true }, { ...scope, eventId })
  })
  assert.equal((await first.pending(scope)).pending, 2)
  assert.equal((await first.history({ model })).events.length, 0)
} finally {
  await first.close()
}

const store = createStore(config)
const peer = createStore(config)
const transport = bigQueryCatalog(config, new BigQuery({ projectId: config.queryProject, location: config.location }))
try {
  assert.equal((await store.project()).projected, 2)
  const historical = (await store.history({ model, kind: 'champion' })).events[0]
  const audit = (await store.history<{generation:string}>({ model, kind: 'audit' })).events[0]
  assert.equal(audit.value.generation, generation)
  const accept = (client: Store) => client.transaction(async (tx) => {
    const old = await tx.get<{revision:number}>('champion', head)
    if (old?.revision !== 1) throw Error('stale')
    tx.put('champion', head, { id: head, revision: 2, runId: run2 }, scope)
  })
  const race = await Promise.allSettled([accept(store), accept(peer)])
  assert.equal(race.filter((attempt) => attempt.status === 'fulfilled').length, 1)
  assert.match(race.find((attempt) => attempt.status === 'rejected')!.reason.message, /stale/)
  assert.equal((await peer.project()).projected, 1)
  await transport.append([historical, historical])
  const history = await store.history({ model, kind: 'champion' })
  assert.equal(history.events.length, 2)
  const current = await store.history({ model, kind: 'champion', current: true })
  assert.equal(current.events.length, 1)
  assert.equal(current.events[0].revision, 2)
  const corrupted = { ...audit, value: { synthetic: true, generation: '0' } }
  corrupted.payloadHash = sha256(eventJson(corrupted))
  await transport.append([corrupted])
  let cursor: string | undefined
  for (let page = 0; page < 10; page++) {
    const stats = await store.reconcile(50, cursor)
    if (!stats.cursor || (await store.pending(scope)).quarantined > 0) break
    cursor = stats.cursor
  }
  assert.equal((await store.history({ model, kind: 'audit' })).events.length, 0)
  assert.deepEqual(await store.pending(scope), { pending: 0, quarantined: 1 })
  assert.equal((await store.get<{generation:string}>('audit', model))?.generation, generation)
  // Distinct records are intentionally written through two independent clients.
  // The global overlap, per-model and exact grants must count each event once.
  const models = Array.from({length: 20}, (_, i) => model + '-' + String(i).padStart(2,'0'))
  const testEnvironment = 'test-' + randomUUID()
  const grants = [
    ...models.map(model => ({model})),
    ...models.map(model => ({model, environment:testEnvironment})),
    ...models.map((_,i) => ({environment:'other-' + i})),
  ]
  await Promise.all(models.map((name, i) => (i % 2 ? peer : store).transaction(tx => {
    tx.put('audit', name, {synthetic:true, generation}, {...scope,model:name,environment:testEnvironment})
  })))
  assert.deepEqual(await store.pendingUnion(grants), {pending:20, quarantined:0})
  assert.deepEqual(await peer.pendingUnion([...grants, {environment:'test'}, {environment:testEnvironment}]), {pending:20, quarantined:1})
  assert.equal((await store.project(50)).quarantined, 0)
  assert.deepEqual(await peer.pendingUnion(grants), {pending:0, quarantined:0})
  const firstPage = await peer.history({kind:'audit',environment:testEnvironment,limit:11})
  assert.ok(firstPage.cursor)
  const lastPage = await store.history({kind:'audit',environment:testEnvironment,limit:11,cursor:firstPage.cursor})
  const visible = [...firstPage.events, ...lastPage.events].map(e=>e.id)
  assert.deepEqual(visible.sort(),models)
  console.log(JSON.stringify({
    test: 'live catalog', target, model, status: 'passed', championRevision: 2,
    simultaneousModels: models.length, overlappingGrants: grants.length + 2, distinctPagedEvents:visible.length,
    duplicateReplays: 2, quarantinedSyntheticEvent: eventId, evidenceRetained: true,
  }))
} catch (cause) {
  const code = cause instanceof Error && 'code' in cause ? String(cause.code) : 'unknown'
  const where = cause instanceof Error ? cause.stack?.split('\n').find(line=>line.includes('catalog/live.ts:')) : undefined
  console.error('Live catalog check failed.', code, where?.trim().slice(-100), model)
  process.exitCode = 1
} finally {
  await Promise.all([store.close(), peer.close()])
}
