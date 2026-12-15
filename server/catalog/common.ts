import { createHash } from 'node:crypto'
import type { CatalogEvent, HistoryPage, HistoryQuery, MetadataPolicy, Page, Scope, SyncCounts } from './types'

export interface Entity {
  kind: string
  id: string
  revision: number
  model: string | null
  environment: string | null
  body: string
}
export interface Envelope {
  key: string
  /** Hash of pre-redaction identity and value. Never exported. */
  sourceHash: string
  event: CatalogEvent
}
export interface Conflict {
  key: string
  eventId: string
  model: string | null
  environment: string | null
  expected: string
  observed: string
  detectedAt: string
}
export interface Batch {
  read(kind: string, id: string): Promise<Entity | null>
  event(key: string): Promise<Envelope | null>
  write(entity: Entity, envelope?: Envelope): void
  conflict(record: Conflict): Promise<void> | void
}
export interface Authority {
  read(kind: string, id: string): Promise<Entity | null>
  list(kind: string, page: Page): Promise<string[]>
  due(now: number, limit: number): Promise<string[]>
  atomic<T>(work: (batch: Batch) => Promise<T>): Promise<T>
  events(limit: number, reconcile: boolean, cursor?: string): Promise<(Envelope & { pending: boolean })[]>
  acknowledge(done: string[], conflicts: Conflict[]): Promise<void>
  pending(scopes: Scope[]): Promise<SyncCounts>
  oldestPendingAt(): Promise<string | null>
  close(): Promise<void>
}
export interface Catalog {
  /** Only canonical, verified rows return a hash. A quarantined ID returns null. */
  lookup(events: CatalogEvent[]): Promise<Map<string, string | null>>
  append(events: CatalogEvent[]): Promise<void>
  history<T>(query: HistoryQuery): Promise<HistoryPage<T>>
}

export function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex')
}
export function canonical(value: unknown): string {
  const json = JSON.stringify(value, (_key, item) => {
    if (typeof item === 'number' && (!Number.isFinite(item) || (Number.isInteger(item) && !Number.isSafeInteger(item)))) {
      throw Error('Store large integer identifiers as strings and represent undefined measurements with null.')
    }
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
  })
  if (json === undefined) throw Error('An operational record must be JSON.')
  return json
}
export function eventJson(event: CatalogEvent): string {
  const { payloadHash: _hash, ...payload } = event
  return canonical(payload)
}
export function identifier(value: string): string {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 320 || /[\u0000-\u001f]/.test(value)) {
    throw Error('Invalid catalog identifier.')
  }
  return value
}
export function pageLimit(limit = 100, max = 1000): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > max) throw Error(`Limit must be between 1 and ${max}.`)
  return limit
}
export function scopeKey({ model, environment }: Scope): string {
  // Fixed alphabet keeps the four prefix ranges disjoint, including UTF-8 names.
  return [model, environment].map((x) => (x !== undefined ? Buffer.from(identifier(x)).toString('base64url') : '')).join(':')
}
export function scopeKeys(record: Pick<Entity, 'model' | 'environment'>): string[] {
  const model = record.model ?? undefined
  const environment = record.environment ?? undefined
  return [...new Set([{}, { model }, { environment }, { model, environment }].map(scopeKey))]
}

// A broader wildcard absorbs every matching pair. Preserving model, environment
// and then exact-pair order also keeps overlaps together in the first query.
export function scopeUnion(input: Scope[]) {
  const models = new Set<string>(), environments = new Set<string>(), pairs = new Map<string, Scope>()
  for (const { model, environment } of input) {
    if (model === undefined && environment === undefined)
      return { global: true, scopes: [{}] as Scope[], models, environments }
    if (model === undefined) environments.add(identifier(environment!))
    else if (environment === undefined) models.add(identifier(model))
    else pairs.set(scopeKey({ model, environment }), { model, environment })
  }
  const scopes: Scope[] = [
    ...Array.from(models, model => ({ model })),
    ...Array.from(environments, environment => ({ environment })),
    ...[...pairs.values()].filter(p => !models.has(p.model!) && !environments.has(p.environment!)),
  ]
  return { global: false, scopes, models, environments }
}

// The database de-duplicates inside an OR query, but not across queries.
// The only possible remaining intersections are model-only and environment-only.
// Count those pairs once with a negative sign in the same database snapshot.
export function* countGroups(input: Scope[]) {
  const { scopes, models, environments } = scopeUnion(input)
  for (let i = 0; i < scopes.length; i += 30)
    yield { scopes: scopes.slice(i, i + 30), sign: 1 }
  if (models.size + environments.size <= 30) return
  let overlap: Scope[] = []
  let i = 0
  for (const model of models) {
    let j = models.size
    for (const environment of environments) {
      if (Math.floor(i / 30) !== Math.floor(j / 30)) overlap.push({ model, environment })
      if (overlap.length === 30) {
        yield { scopes: overlap, sign: -1 }
        overlap = []
      }
      j++
    }
    i++
  }
  if (overlap.length) yield { scopes: overlap, sign: -1 }
}

// The dashboard authorizes these records by fields in the body. The catalog
// and scoped indexes use the envelope. A mismatch would make a single write
// visible under two different grants.
const scopedKinds = new Set(['binding', 'dataset', 'run', 'champion', 'handoff'])
export function embeddedScope(kind: string, id: string, value: unknown): Scope {
  if (!scopedKinds.has(kind) || !value || typeof value !== 'object') return {}
  const row = value as Record<string, string>
  if (row.id !== undefined && row.id !== id) throw Error('Record identity differs from its catalog key.')
  return { model: row.model, environment: row.environment }
}

export function checkScope(scope: Scope, record: Pick<Entity, 'model' | 'environment'>) {
  if ((scope.model !== undefined && scope.model !== record.model) ||
      (scope.environment !== undefined && scope.environment !== record.environment)) {
    throw Error('Record scope differs from its catalog envelope.')
  }
}

// Only user-supplied query errors may be returned to the client. Integrity errors
// and backend diagnostics must stay on the operator side of the API.
export class CatalogQueryError extends Error {}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

export function historyConditions(query: HistoryQuery) {
  const clauses: string[] = []
  const params: Record<string, string> = {}
  for (const field of ['kind', 'id', 'model', 'environment'] as const) {
    const value = query[field]
    if (value === undefined) continue
    clauses.push(`${field === 'id' ? 'entity_id' : field} = @${field}`)
    try {
      params[field] = identifier(value)
    } catch {
      throw new CatalogQueryError('Invalid catalog ' + field + '.')
    }
  }
  // All writers emit UTC ISO timestamps with millisecond precision. Use that same
  // representation for keyset pagination in both backends.
  for (const field of ['since', 'until'] as const) {
    if (query[field] === undefined) continue
    if (!Number.isFinite(Date.parse(query[field]))) throw new CatalogQueryError('Invalid catalog time range.')
    params[field] = new Date(query[field]).toISOString()
    clauses.push(`committed_iso ${field === 'since' ? '>=' : '<'} @${field}`)
  }
  if (query.cursor !== undefined) {
    try {
      if (query.cursor.length > 1024) throw Error()
      const decoded = Buffer.from(query.cursor, 'base64url')
      const position: unknown = JSON.parse(decoded.toString('utf8'))
      if (decoded.toString('base64url') !== query.cursor || !Array.isArray(position) ||
          position.length !== 2 || !validTimestamp(position[0])) throw Error()
      params.cursorTime = position[0]
      params.cursorId = identifier(position[1])
    } catch {
      throw new CatalogQueryError('Invalid catalog cursor. Refresh history to start again.')
    }
    clauses.push('(committed_iso < @cursorTime OR (committed_iso = @cursorTime AND event_id < @cursorId))')
  }
  if (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 1000))
    throw new CatalogQueryError('Limit must be between 1 and 1000.')
  return { where: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '', params, limit: query.limit ?? 100 }
}
export function historyPage<T>(rows: Record<string, unknown>[], limit: number, query: HistoryQuery): HistoryPage<T> {
  const events = rows.slice(0, limit).map((row) => {
    if (typeof row.event_json !== 'string' || sha256(row.event_json) !== row.payload_hash) {
      throw Error('Catalog event failed integrity verification. Run reconciliation.')
    }
    // The SQL view checks duplicated fields. Check the actual envelope against
    // the authorized request too, including if an older view has drifted.
    const event = JSON.parse(row.event_json) as CatalogEvent<T>
    const matches = (['kind', 'id', 'model', 'environment'] as const)
      .every(key => query[key] === undefined || event[key] === query[key])
    if (event.schemaVersion !== 1 || !matches || !validTimestamp(event.committedAt) ||
        !Number.isSafeInteger(event.revision) || event.revision < 1 ||
        typeof event.eventId !== 'string' || !event.eventId) {
      throw Error('Catalog event failed integrity verification. Run reconciliation.')
    }
    checkScope(embeddedScope(event.kind, event.id, event.value), event)
    return { ...event, payloadHash: row.payload_hash }
  })
  const last = events.at(-1)
  const cursor = rows.length > limit && last
    ? Buffer.from(JSON.stringify([last.committedAt, last.eventId])).toString('base64url')
    : null
  return { events, cursor }
}

// Never place row data, serialized estimators or credential material in either
// database. Use generation-pinned object references. The API still owns input
// schemas, free-text rules, record authorization and output decisions.
export function validateBody(body: string) {
  if (Buffer.byteLength(body) > 800 * 1024) throw Error('Record exceeds 800 KiB. Publish large evidence in environment storage.')
  if (/"(?:patient|encounter)[_-]?ids?"\s*:/i.test(body)) {
    // Healthpipe records column names and schema descriptors. An arbitrary
    // alphanumeric patient ID can look exactly like a column name, so check
    // its structural context before allowing it into either database.
    function checkReferences(node: unknown, parent?: string) {
      if (!node || typeof node !== 'object') return
      for (const [key, value] of Object.entries(node)) {
        if (/^(?:patient|encounter)[_-]?ids?$/i.test(key)) {
          if ((parent !== 'schema' && parent !== 'config') || typeof value !== 'string' ||
              !/^[A-Za-z_][A-Za-z_0-9[\], .-]{0,127}$/.test(value)) {
            throw Error('Keep patient and encounter identifiers in the approved environment.')
          }
        } else {
          checkReferences(value, key)
        }
      }
    }
    checkReferences(JSON.parse(body))
  }
  if (/"(?:token|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|password|credentials|authorization|cookie|patient[_-]?rows|predictions|report[_-]?html|pickle)"\s*:/i.test(body) ||
      /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|[?&](?:X-Goog-(?:Algorithm|Signature|Credential)|X-Amz-Signature|token|access_token|Signature)=|Bearer\s+[A-Za-z0-9._-]{8,}|ya29\.|:\/\/[^/" ]+@)/i.test(body)) {
    throw Error('Do not persist patient-level data, credentials, signed URLs or inline artifacts.')
  }
}

export function permittedMetadata(value: unknown, policy: MetadataPolicy, kind: string): unknown {
  const floor = policy.minGroupSize ?? 0
  const text = /^(?:reason|reasons|comment|comments|notes|purpose|population|description|message|error|repairError|detail|details)$/i
  const evidence = /^(?:metrics|score|scores|observations?|candidate|baseline|internal|dummy|undefinedReasons|comparisons?|improvement|relative|rawDelta|uncertainty|intervals?|trials?|positives|patients|counts|rows|value|precision|recall|calibration|thresholds|classCounts|subgroups?|modelCardPolicy)$/i
  function visit(node: unknown, inherited?: number): unknown {
    if (Array.isArray(node)) return node.map((item) => visit(item, inherited))
    if (!node || typeof node !== 'object') return node
    const row = node as Record<string, unknown>
    const basis = row.basis as Record<string, unknown> | undefined
    const support = (r?: Record<string, unknown>) => [
      r?.rows, r?.patients, r?.positives, r?.count,
      typeof r?.rows === 'number' && typeof r?.positives === 'number' ? r.rows - r.positives : undefined,
      ...Object.values((r?.classCounts ?? {}) as object),
    ]
    const counts = [inherited, ...support(row), ...support(basis)]
      .filter((n): n is number => typeof n === 'number')
    const size = counts.length ? Math.min(...counts) : undefined
    const small = floor > 0 && (size === undefined || size < floor)
    const result: Record<string, unknown> = Object.create(null)
    for (const [key, child] of Object.entries(row)) {
      if (key === 'exclusions' && floor && child && typeof child === 'object' && !Array.isArray(child)) {
        result[key] = Object.fromEntries(Object.entries(child).map(([reason, count]) =>
          [reason, typeof count === 'number' && count >= floor ? count : null],
        ))
      } else if (!policy.allowFreeText && text.test(key)) {
        result[key] = null
      } else if (small && (evidence.test(key) || (key === 'metric' && typeof child !== 'string') ||
        (kind === 'metric' && typeof child === 'number' && key !== 'revision'))) {
        result[key] = null
        result.metadataSuppressed = true
      } else {
        result[key] = visit(child, size)
      }
    }
    return result
  }
  return visit(value)
}
