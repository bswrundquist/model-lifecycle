import type { CatalogEvent, HistoryQuery, Page, Store, StoreConfig, Transaction, WriteMeta } from './types'
import {
  type Authority, type Batch, type Catalog, type Conflict, type Entity, type Envelope,
  canonical, checkScope, embeddedScope, eventJson, identifier, pageLimit, permittedMetadata, sha256, validateBody,
} from './common'
import { openSQLite } from './sqlite'
import { openCloud } from './cloud'
import { journalEntries, journalKind } from './changes'

interface Change { kind: string; id: string; body: string; meta: WriteMeta }
const documentKey = (kind: string, id: string) => canonical([identifier(kind), identifier(id)])

function collision(envelope: Envelope, expected: string, observed: string): Conflict {
  return {
    eventId: envelope.event.eventId,
    model: envelope.event.model,
    environment: envelope.event.environment,
    key: sha256(canonical([envelope.key, expected, observed])),
    expected, observed, detectedAt: new Date().toISOString(),
  }
}

async function commit<T>(batch: Batch, config: StoreConfig, work: (tx: Transaction) => Promise<T> | T) {
  const changes = new Map<string, Change>()
  const records = new Map<string, Promise<Entity | null>>()
  const load = (kind: string, id: string) => {
    const key = documentKey(kind, id)
    if (!records.has(key)) records.set(key, batch.read(kind, id))
    return records.get(key)!
  }
  // Stage all writes until all reads (including automatic revision checks) finish.
  // This also lets subsequent reads see updates staged earlier in this callback.
  const result = await work({
    async get<V>(kind: string, id: string): Promise<V | null> {
      const body = changes.get(documentKey(kind, id))?.body ?? (await load(kind, id))?.body
      return body ? JSON.parse(body) : null
    },
    put(kind, id, value, meta = {}) {
      if (kind === journalKind) throw Error('Dashboard journal is managed by the operational store.')
      const body = canonical(value)
      validateBody(body)
      validateBody(canonical({ kind, id, meta }))
      changes.set(documentKey(kind, id), { kind, id, body, meta: { ...meta } })
    },
  })
  const writes: { entity: Entity; envelope?: Envelope }[] = []
  const seen = new Map<string, Envelope>()
  const ordered = [...changes.values()]
  if (ordered.length > 240) throw Error('Split this change into batches of at most 240 records.')
  // Fetch automatic revision reads concurrently. In particular, do not add two
  // sequential network round trips per item in a bulk configuration import.
  const previous = await Promise.all(ordered.map(({ kind, id }) => load(kind, id)))
  const ids = ordered.map(({ kind, id, meta }, index) =>
    identifier(meta.eventId ?? sha256(canonical([kind, id, (previous[index]?.revision ?? 0) + 1]))),
  )
  const priorEvents = await Promise.all(ordered.map(({ meta }, index) =>
    meta.project === false ? null : batch.event(sha256(ids[index])),
  ))
  const committedAt = new Date().toISOString()
  for (const [index, { kind, id, body, meta }] of ordered.entries()) {
    const old = previous[index]
    const revision = (old?.revision ?? 0) + 1
    const value = JSON.parse(body)
    const scope = embeddedScope(kind, id, value)
    const model = meta.model ?? old?.model ?? scope.model ?? null
    const environment = meta.environment ?? old?.environment ?? scope.environment ?? null
    if (model !== null) identifier(model)
    if (environment !== null) identifier(environment)
    const entity = { kind, id, revision, model, environment, body }
    checkScope(scope, entity)
    const changedScope = old && (old.model !== model || old.environment !== environment)
    if (meta.project === false) {
      if (changedScope) throw Error('Cannot reassign a catalog record to another scope.')
      if (meta.eventId) throw Error('An event ID requires catalog projection.')
      writes.push({ entity })
      continue
    }
    const identity = {
      kind, id, model, environment,
      actor: identifier(meta.actor ?? 'system'), action: identifier(meta.action ?? 'write'),
    }
    const eventId = ids[index]
    const key = sha256(eventId)
    const sourceHash = sha256(canonical({ identity, body }))
    const existing = seen.get(key) ?? priorEvents[index]
    if (existing) {
      if (existing.sourceHash !== sourceHash) {
        await batch.conflict(collision(existing, existing.sourceHash, sourceHash))
        return { conflict: true as const }
      }
      continue // explicit identical replay, including after a later revision
    }
    if (changedScope) throw Error('Cannot reassign a catalog record to another scope.')
    const event: CatalogEvent = {
      schemaVersion: 1, eventId, ...identity, revision, committedAt, payloadHash: '',
      value: permittedMetadata(value, { minGroupSize: config.kind === 'cloud' ? 10 : 0, ...config.metadata }, kind),
    }
    event.payloadHash = sha256(eventJson(event))
    const envelope = { key, sourceHash, event }
    seen.set(key, envelope)
    writes.push({ entity, envelope })
  }
  for (const entity of await journalEntries(batch, writes.map(w => w.entity))) writes.push({ entity })
  if (Buffer.byteLength(JSON.stringify(writes)) > 8 * 1024 * 1024) {
    throw Error('Metadata transaction exceeds 8 MiB. Use smaller batches or environment artifact references.')
  }
  for (const { entity, envelope } of writes) batch.write(entity, envelope)
  return { conflict: false as const, result }
}

async function project(authority: Authority, catalog: Catalog, reconcile: boolean, limit = 50, cursor?: string) {
  const rows = await authority.events(pageLimit(limit, 200), reconcile, cursor)
  const stats = {
    projected: 0, replayed: 0, quarantined: 0,
    cursor: rows.length === limit ? rows.at(-1)!.key : null,
  }
  if (!rows.length) return stats
  const events = rows.map((row) => row.event)
  const actual = await catalog.lookup(events)
  // A lone conflicting copy is still canonical until the authority's version
  // appears alongside it. Publish both as evidence so neither wins by arrival.
  const publish = events.filter(event => {
    const seen = actual.get(event.eventId)
    return seen === undefined || (seen !== null && seen !== event.payloadHash)
  })
  if (publish.length) {
    // Neither the transport ACK nor a streaming insert ID is a uniqueness proof.
    // A crash or ambiguous response leaves the complete batch retryable.
    await catalog.append(publish)
    const refreshed = await catalog.lookup(publish)
    for (const event of publish) {
      const observed = refreshed.get(event.eventId)
      if (observed === undefined || (observed !== null && observed !== event.payloadHash))
        throw Error('Catalog ingestion not yet visible. Events remain pending.')
      actual.set(event.eventId, observed)
    }
  }
  const done: string[] = []
  const conflicts: Conflict[] = []
  for (const row of rows) {
    const { eventId, payloadHash } = row.event
    if (!actual.has(eventId)) throw Error('Catalog ingestion not yet visible. Events remain pending.')
    const observed = actual.get(eventId)
    if (observed !== payloadHash) {
      conflicts.push(collision(row, payloadHash, observed ?? 'conflicting raw events'))
      stats.quarantined++
    } else {
      // Reconciliation checks the complete history. Avoid rewriting every
      // already acknowledged Firestore document during a clean replay.
      if (row.pending) done.push(row.key)
      if (publish.includes(row.event)) stats.projected++
      else stats.replayed++
    }
  }
  if (done.length || conflicts.length) await authority.acknowledge(done, conflicts)
  return stats
}

export function createStore(config: StoreConfig): Store {
  if (config.metadata?.minGroupSize !== undefined && (!Number.isSafeInteger(config.metadata.minGroupSize) || config.metadata.minGroupSize < 0)) {
    throw Error('Invalid minimum group size.')
  }
  const { authority, catalog } = config.kind === 'sqlite' ? openSQLite(config.path) : openCloud(config)
  return {
    async get<T>(kind: string, id: string): Promise<T | null> {
      const record = await authority.read(identifier(kind), identifier(id))
      return record ? JSON.parse(record.body) : null
    },
    async list<T>(kind: string, page: Page = {}): Promise<T[]> {
      if (page.model !== undefined) identifier(page.model)
      if (page.environment !== undefined) identifier(page.environment)
      if (page.cursor) identifier(page.cursor)
      const values = await authority.list(identifier(kind), { ...page, limit: pageLimit(page.limit) })
      return values.map((value) => JSON.parse(value))
    },
    async due(now: number, limit?: number) {
      if (!Number.isFinite(now) || now < 0) throw Error('Expected a nonnegative clock in milliseconds.')
      return authority.due(now, pageLimit(limit))
    },
    async transaction<T>(work: (tx: Transaction) => Promise<T> | T) {
      const outcome = await authority.atomic((batch) => commit(batch, config, work))
      if (outcome.conflict) throw Error('Event ID conflicts with earlier content. The write was quarantined.')
      return outcome.result
    },
    history<T>(query: HistoryQuery = {}) { return catalog.history<T>(query) },
    async pending(scope = {}) {
      const scopes = Array.isArray(scope) ? scope : [scope]
      if (!scopes.length) return { pending: 0, quarantined: 0 }
      if (scopes.length > 30) throw Error('Use at most 30 scopes per synchronization query.')
      return authority.pending(scopes)
    },
    async pendingUnion(scopes) {
      return scopes.length ? authority.pending(scopes) : { pending: 0, quarantined: 0 }
    },
    async diagnostics() {
      const [counts, oldestPendingAt] = await Promise.all([authority.pending([{}]), authority.oldestPendingAt()])
      return { ...counts, oldestPendingAt }
    },
    project: (limit) => project(authority, catalog, false, limit),
    reconcile: (limit, cursor) => project(authority, catalog, true, limit, cursor),
    close: () => authority.close(),
  }
}
