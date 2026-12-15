import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { inspectSource } from '../../server/workbench/source'
import { authorizeExport } from '../../server/workbench/exports'
import { contracts } from '../../server/workbench/schemas'
import type { Context } from '../../server/workbench/core'
import type { Principal } from '../../server/workbench/auth'
import { href, parseHash } from '../../src/workbench/navigation'

test('source exports recheck the registered revision and grants before auditing an action', async () => {
  const d = { id: 'registered', model: 'admission', environment: 'dev', revision: 2 }
  const events: unknown[][] = []
  const ctx = {
    store: {
      transaction: (work: (tx: unknown) => Promise<void>) =>
        work({ get: async () => d, put: (...args: unknown[]) => events.push(args) }),
    },
  } as unknown as Context
  const actor: Principal = {
    id: 'reader',
    roles: [{ model: d.model, environment: d.environment, role: 'viewer' }],
  }
  const request = { ...d, type: 'source-manifest', action: 'download' }
  await assert.rejects(authorizeExport(ctx, actor, { ...request, environment: 'qa' }), /Permission denied/)
  await assert.rejects(authorizeExport(ctx, actor, { ...request, revision: 1 }), /Publication changed/)
  await assert.rejects(authorizeExport(ctx, actor, { ...request, uri: 'gs:\/\/unregistered' }))
  assert.equal(events.length, 0)
  await authorizeExport(ctx, actor, request)
  assert.equal(events.length, 1)
  assert.equal(events[0][0], 'audit')
  assert.deepEqual(events[0][3], {
    model: d.model,
    environment: d.environment,
    actor: 'reader',
    action: 'export-download',
  })
})

test('publication export contract preserves generation strings and excludes row content', () => {
  const schema = contracts['source-manifest'].shape.value.shape.manifest
  const uri = 'gs://source/synthetic#18446744073709551615'
  const sha256 = 'a'.repeat(64)
  const metadata = {
    ok: true,
    at: new Date().toISOString(),
    schema: { age: 'number' },
    coverage: null,
    definition: 'synthetic',
    population: 'test',
    rowKey: 'row',
    groupKey: null,
    table: uri,
    tableSha256: sha256,
    assignment: uri,
    assignmentSha256: sha256,
    shards: [{ uri, sha256 }],
  }
  assert.equal(schema.parse(metadata).shards[0].uri, uri)
  assert.equal(schema.safeParse({ ...metadata, patients: [{ age: 20 }] }).success, false)
})

test('data links preserve model, environment and selected publication independently of pipeline', () => {
  const scope = { model: 'risk', environment: 'test-site' }
  for (const page of ['models', 'family', 'data', 'source', 'train'] as const) {
    const parsed = parseHash(
      href(page, { ...scope, id: 'pipeline-1', dataset: 'approved-v2', filter: 'splits' }),
    )
    assert.equal(parsed.page, page)
    assert.equal(parsed.environment, scope.environment)
    assert.equal(parsed.model, scope.model)
    assert.equal(parsed.dataset, 'approved-v2')
    assert.equal(parsed.id, 'pipeline-1')
    assert.equal(parsed.filter, 'splits')
  }
})

test('source metadata requires scoped access and exact registered revisions before any object read', async () => {
  const query = { model: 'risk', environment: 'qa', id: 'd', revision: 3 }
  const actor: Principal = { id: 'a', roles: [{ model: 'risk', environment: 'qa', role: 'viewer' }] }
  let calls = 0
  const ctx = {
    store: {
      get: async (kind: string) => {
        calls++
        return kind === 'dataset' ? query : undefined
      },
    },
  } as unknown as Context
  await assert.rejects(inspectSource(ctx, actor, { ...query, environment: 'prod' }), /Permission denied/)
  await assert.rejects(
    inspectSource(ctx, actor, { ...query, inputManifest: 'gs:\/\/unregistered/file#1' }),
    /Unrecognized key/,
  )
  assert.equal(calls, 0)
  await assert.rejects(inspectSource(ctx, actor, { ...query, revision: 1 }), /Publication changed/)
  await assert.rejects(
    inspectSource(
      ctx,
      { ...actor, roles: [{ model: '*', environment: '*', role: 'viewer' }] },
      { ...query, model: 'other' },
    ),
    /unavailable/,
  )
  await assert.rejects(inspectSource(ctx, actor, query), /destination binding/)
})
