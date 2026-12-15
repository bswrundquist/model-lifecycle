import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { BigQuery } from '@google-cloud/bigquery'
import { CatalogQueryError, createStore, type Page, type Store } from '../../server/catalog'
import { bigQueryCatalog } from '../../server/catalog/cloud'
import { countGroups, eventJson, sha256 } from '../../server/catalog/common'
import { dashboard, visibleConfiguration } from '../../server/workbench/dashboard'
import { preflight } from '../../server/workbench/preflight'
import { server } from '../../server/workbench/api'
import type { Context } from '../../server/workbench/core'
import type { Principal } from '../../server/workbench/auth'

const scope = { model: 'risk', environment: 'qa' }
const viewer = (model: string, environment: string) => ({ model, environment, role: 'viewer' as const })
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'wb-catalog-isolated-'))
  const path = join(root, 'catalog.sqlite')
  const store = createStore({ kind: 'sqlite', path })
  const ctx: Context = {
    store,
    root,
    healthpipe: root,
    mode: 'local',
    catalog: { project: 'local', dataset: 'catalog', location: 'test', queryProject: 'local' },
  }
  t.after(async () => {
    await store.close()
    await rm(root, { recursive: true, force: true })
  })
  return { ctx, store, path }
}

test('a conflicting sole raw copy cannot remain canonical or resurrect the previous champion', async (t) => {
  const { store, path } = await fixture(t)
  for (const runId of ['first', 'second']) {
    await store.transaction((tx) => tx.put('champion', 'head', { id: 'head', ...scope, runId }, scope))
    await store.project()
  }
  const db = new DatabaseSync(path)
  try {
    const second = (await store.history({ ...scope, current: true })).events[0]
    const wrong = eventJson({ ...second, value: { id: 'head', ...scope, runId: 'unapproved' } })
    // A self-consistent, but independently altered payload has a valid local checksum.
    db.prepare('UPDATE wb_raw_v1 SET event_json=?,payload_hash=? WHERE revision=2').run(wrong, sha256(wrong))
    assert.equal((await store.reconcile()).quarantined, 1)
    assert.equal((await store.history({ ...scope, current: true })).events.length, 0)
    assert.deepEqual(
      (await store.history(scope)).events.map((e) => e.revision),
      [1],
    )
    assert.equal((await store.get<{ runId: string }>('champion', 'head'))?.runId, 'second')
    assert.deepEqual(await store.pending(scope), { pending: 0, quarantined: 1 })
    const original = db.prepare('SELECT body FROM wb_conflicts_v1').get()
    await store.reconcile()
    assert.deepEqual(db.prepare('SELECT body FROM wb_conflicts_v1').get(), original)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM wb_raw_v1 WHERE revision=2').get()?.n, 2)
  } finally {
    db.close()
  }
})

test('clean reconciliation avoids rewriting every confirmed outbox row and rejects invalid query inputs', async (t) => {
  const { store, path } = await fixture(t)
  await store.transaction((tx) => {
    for (const id of ['a', 'b', 'c']) tx.put('audit', id, { id }, scope)
  })
  await store.project()
  const db = new DatabaseSync(path)
  try {
    db.exec(
      "CREATE TRIGGER no_rewrite BEFORE UPDATE ON wb_outbox_v1 BEGIN SELECT RAISE(ABORT,'unexpected rewrite'); END",
    )
    assert.equal((await store.reconcile()).replayed, 3)
  } finally {
    db.close()
  }
  const first = await store.history({ ...scope, limit: 1 })
  const cursor = first.cursor!
  const extra = Buffer.from(JSON.stringify([first.events[0].committedAt, 'a', 'extra'])).toString('base64url')
  for (const bad of [
    { cursor: cursor + '!' },
    { cursor: extra },
    { cursor: '***' },
    { model: '' },
    { since: 'invalid' },
    { limit: -1 },
  ])
    await assert.rejects(store.history(bad), CatalogQueryError)
  const second = await store.history({ ...scope, cursor, limit: 2 })
  assert.equal(second.cursor, null)
  assert.equal(new Set([...first.events, ...second.events].map((e) => e.eventId)).size, 3)
})

test('invalid history cursor is a sanitized client error on an isolated API', async (t) => {
  const { ctx } = await fixture(t)
  const api = server(ctx)
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  try {
    const address = api.address()
    assert.ok(address && typeof address === 'object')
    const response = await fetch(`http://127.0.0.1:${address.port}/api/wb/history?cursor=not-a-cursor`)
    assert.equal(response.status, 400)
    const payload = (await response.json()) as { error: string }
    assert.match(payload.error, /Invalid catalog cursor/)
    assert.ok(!payload.error.includes('not-a-cursor'))
  } finally {
    await new Promise<void>((resolve) => api.close(() => resolve()))
  }
})

test('rejects out-of-scope payloads at commit and at the history boundary even with a correct digest', async (t) => {
  const { store } = await fixture(t)
  const row = { id: 'run1', ...scope }
  await assert.rejects(
    store.transaction((tx) => tx.put('run', row.id, { ...row, environment: 'prod' }, scope)),
    /scope/,
  )
  await assert.rejects(
    store.transaction((tx) => tx.put('run', row.id, { ...row, id: 'different' }, scope)),
    /identity/,
  )
  await store.transaction((tx) => tx.put('run', row.id, row))
  assert.deepEqual(await store.list('run', scope), [row])
  await store.project()
  const event = (await store.history(scope)).events[0]
  let payload = eventJson(event)
  const transport = bigQueryCatalog(
    {
      kind: 'cloud',
      project: 'synthetic-app',
      catalogProject: 'synthetic-catalog',
      queryProject: 'synthetic-query',
      dataset: 'test',
      location: 'us-central1',
    },
    {
      dataset: () => ({ table: () => ({}) }),
      query: () => [[{ event_json: payload, payload_hash: sha256(payload) }]],
    } as unknown as BigQuery,
  )
  assert.deepEqual((await transport.history(scope)).events, [event])
  payload = eventJson({ ...event, environment: 'prod' })
  await assert.rejects(transport.history(scope), /integrity/)
  payload = eventJson({ ...event, value: { ...row, model: 'hidden' } })
  await assert.rejects(transport.history(scope), /scope/)
})

test('overlapping grants beyond one query count profile and unbound history once without scanning bindings', async (t) => {
  const { ctx, store } = await fixture(t)
  const actor: Principal = {
    id: 'analyst',
    roles: [
      ...Array.from({ length: 20 }, (_, i) => viewer('model-' + i, '*')),
      ...Array.from({ length: 12 }, (_, i) => viewer('*', 'env-' + i)),
      viewer('other', 'qa'),
      viewer('other', 'qa'),
      viewer('model-1', 'env-11'),
    ],
  }
  const start = await dashboard(ctx, actor)
  const intersection = { model: 'model-1', environment: 'env-11' }
  await store.transaction((tx) => {
    tx.put('audit', 'model-change', {}, { model: 'model-3' })
    tx.put('audit', 'profile-change', {}, { environment: 'env-4' })
    tx.put('audit', 'unbound', {}, { model: 'other', environment: 'qa' })
    tx.put('audit', 'overlap', {}, { ...intersection, eventId: 'original' })
    tx.put('audit', 'denied', {}, { model: 'hidden', environment: 'prod' })
    tx.put('audit', 'private', {})
  })
  await assert.rejects(
    store.transaction((tx) =>
      tx.put('audit', 'overlap', { changed: true }, { ...intersection, eventId: 'original' }),
    ),
    /quarantined/,
  )
  const guarded: Store = {
    ...store,
    async list<T>(kind: string, page?: Page) {
      assert.notEqual(kind, 'binding')
      return store.list<T>(kind, page)
    },
  }
  const update = await dashboard({ ...ctx, store: guarded }, actor, start.cursor)
  assert.ok(update.partial)
  assert.deepEqual(update.sync, { pending: 4, quarantined: 1 })
  assert.deepEqual(await store.pending(), { pending: 6, quarantined: 1 })
  await store.project()
  assert.deepEqual((await dashboard(ctx, actor, update.cursor)).sync, { pending: 0, quarantined: 1 })
})

test('count groups stay bounded and exact across many overlapping wildcard partitions', () => {
  const models = Array.from({ length: 41 }, (_, i) => ({ model: 'm' + i }))
  const environments = Array.from({ length: 37 }, (_, i) => ({ environment: 'e' + i }))
  const groups = [...countGroups([...models, ...environments, ...models, scope, scope])]
  assert.ok(groups.every((g) => g.scopes.length > 0 && g.scopes.length <= 30))
  for (const model of [...models.map((x) => x.model), 'risk', 'none', undefined])
    for (const environment of [...environments.map((x) => x.environment), 'qa', 'none', undefined]) {
      const matching = groups.filter((g) =>
        g.scopes.some(
          (s) => (!s.model || s.model === model) && (!s.environment || s.environment === environment),
        ),
      )
      const expected = Number(
        !!model?.startsWith('m') ||
          !!environment?.startsWith('e') ||
          (model === 'risk' && environment === 'qa'),
      )
      assert.equal(
        matching.reduce((total, g) => total + g.sign, 0),
        expected,
      )
    }
})

test('scoped dashboard and historical pipeline exports page through authorized runs only', async (t) => {
  const { ctx, store } = await fixture(t)
  const actor: Principal = { id: 'viewer', roles: [viewer('risk', 'qa')] }
  await store.transaction((tx) => {
    for (const id of ['current', 'historical', 'unavailable']) tx.put('pipeline', id, { id })
    tx.put('profile', 'qa', { id: 'qa', destinations: [] }, { environment: 'qa' })
    tx.put('model', 'risk', { id: 'risk' }, { model: 'risk' })
    tx.put('binding', 'risk--qa', { id: 'risk--qa', ...scope, profile: 'qa', pipeline: 'current' }, scope)
  })
  for (let i = 0; i < 503; i += 100)
    await store.transaction((tx) => {
      for (let j = i; j < Math.min(503, i + 100); j++) {
        for (const environment of ['qa', 'prod']) {
          const id = environment + '-' + String(j).padStart(4, '0')
          const pipeline = environment === 'qa' ? 'historical' : 'unavailable'
          tx.put(
            'run',
            id,
            {
              ...scope,
              environment,
              id,
              operationId: id,
              createdAt: '2026-01-01T00:00:00.000Z',
              resolved: { pipeline: { id: pipeline } },
            },
            { ...scope, environment, project: false },
          )
        }
      }
    })
  const cursors: (string | undefined)[] = []
  const watched: Store = {
    ...store,
    async list<T>(kind: string, page?: Page) {
      if (!kind.startsWith('_')) {
        assert.equal(page?.model, scope.model)
        assert.equal(page?.environment, scope.environment)
        if (kind === 'run') cursors.push(page.cursor)
      }
      return store.list<T>(kind, page)
    },
    async get<T>(kind: string, id: string) {
      assert.notEqual(id, 'unavailable')
      return store.get<T>(kind, id)
    },
  }
  const scoped = { ...ctx, store: watched }
  const state = await dashboard(scoped, actor)
  assert.ok(!state.partial)
  assert.equal(state.runs.length, 503)
  assert.equal(state.runs[0].id, 'qa-0502')
  assert.deepEqual(cursors, [undefined, 'qa-0499'])
  assert.deepEqual(
    state.pipelines.map((p) => p.id),
    ['current', 'historical'],
  )
  assert.ok(!JSON.stringify(state).includes('unavailable'))
  const visible = await visibleConfiguration(scoped, actor, ['historical', 'unavailable'])
  assert.deepEqual(
    visible.pipelines.map((p) => p.id),
    ['current', 'historical'],
  )
})

test('preflight refuses guessed integrations before reading their pins or invoking a runtime', async (t) => {
  const { ctx, store } = await fixture(t)
  const actor: Principal = { id: 'scientist', roles: [{ ...scope, role: 'contributor' }] }
  await store.transaction((tx) => {
    tx.put('model', 'risk', { id: 'risk', task: 'binary', target: 'outcome' }, { model: 'risk' })
    tx.put(
      'profile',
      'qa',
      {
        id: 'qa',
        destinations: [],
        settings: {
          project: 'test-project',
          region: 'us-central1',
          runner: 'run',
          submitter: 'submit',
          evaluator: 'eval',
          metadataStore: 'metadata',
          artifactProject: 'archive-project',
          costCenter: 'team',
          artifactRoot: 'archive',
          pipelineRoot: 'pipelines',
          configRoot: 'configs',
          evaluationRoot: 'evaluations',
        },
      },
      { environment: 'qa' },
    )
    tx.put(
      'binding',
      'risk--qa',
      {
        id: 'risk--qa',
        ...scope,
        profile: 'qa',
        pipeline: 'default',
        dataset: 'data',
        settings: {},
        allowOverrides: [],
      },
      scope,
    )
    tx.put(
      'dataset',
      'data',
      {
        id: 'data',
        ...scope,
        task: 'binary',
        target: 'outcome',
        split: 'group',
      },
      scope,
    )
    tx.put('pipeline', 'private', {
      id: 'private',
      task: 'binary',
      split: 'group',
      secretRef: 'restricted-build',
      commit: '0'.repeat(40),
    })
    tx.put('pipeline', 'default', { id: 'default', task: 'regression', split: 'group' })
    tx.put('pipeline', 'prior', { id: 'prior', task: 'multiclass', split: 'group' })
    tx.put('run', 'earlier', { id: 'earlier', ...scope, resolved: { pipeline: { id: 'prior' } } }, scope)
  })
  const queried: string[] = []
  const watched: Store = {
    ...store,
    async get<T>(kind: string, id: string) {
      if (kind === 'pipeline') queried.push(id)
      return store.get<T>(kind, id)
    },
  }
  const review = (pipeline: string, sourceRunId?: string) =>
    preflight({ ...ctx, store: watched }, actor, { ...scope, pipeline, sourceRunId })
  const denied = await review('private')
  assert.equal(denied.ready, false)
  assert.equal(denied.resolved, undefined)
  assert.match(denied.checks.at(-1)!.detail, /available in your workspace/)
  assert.deepEqual(denied.checks, (await review('missing')).checks)
  assert.ok(!JSON.stringify(denied).includes('restricted-build'))
  assert.match((await review('private', 'unknown')).checks.at(-1)!.detail, /verified source/)
  assert.ok(!queried.includes('private') && !queried.includes('missing'))
  // These deliberately incompatible contracts pass the access check and stop
  // at validation, before any training, compilation or cloud access.
  for (const pipeline of ['default', 'prior'])
    assert.match((await review(pipeline)).checks.at(-1)!.detail, /task and split contract/)
  assert.equal((await store.list('quota')).length, 0)
})
