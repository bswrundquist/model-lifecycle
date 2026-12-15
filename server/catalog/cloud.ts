import { FieldPath, Firestore } from '@google-cloud/firestore'
import { BigQuery } from '@google-cloud/bigquery'
import type { CatalogEvent, CloudConfig, HistoryQuery } from './types'
import {
  type Authority, type Catalog, type Conflict, type Entity, type Envelope,
  countGroups, eventJson, historyConditions, historyPage, scopeKey, scopeKeys, sha256,
} from './common'

// Single-field range index with a stable ID tie-break. IEEE-754 big-endian
// encoding sorts nonnegative millisecond timestamps including jitter fractions.
function scheduleKey(time: number) {
  const bytes = Buffer.alloc(8)
  bytes.writeDoubleBE(Math.max(0, time))
  return bytes.toString('hex')
}

function documentFields(row: Entity) {
  const model = row.model ?? undefined
  const environment = row.environment ?? undefined
  const work = row.kind === 'work' ? JSON.parse(row.body) : null
  return {
    ...row,
    ...(work && !work.done ? { ready: scheduleKey(Math.max(work.due ?? 0, work.until ?? 0)) + ':' + row.id } : {}),
    byModel: scopeKey({ model }) + '#' + row.id,
    byEnvironment: scopeKey({ environment }) + '#' + row.id,
    byScope: scopeKey({ model, environment }) + '#' + row.id,
  }
}

function firestoreAuthority(db: Firestore): Authority {
  const entries = (kind: string) => db.collection('wb_entities_v1').doc(sha256(kind)).collection('records')
  const document = (kind: string, id: string) => entries(kind).doc(sha256(id))
  const outbox = db.collection('wb_outbox_v1')
  const conflicts = db.collection('wb_conflicts_v1')
  const quarantine = (item: Conflict) => ({ ...item, scopes: scopeKeys(item) })
  return {
    async read(kind, id) {
      return (await document(kind, id).get()).data() as Entity | undefined ?? null
    },
    async due(now, limit) {
      // Completed work has no ready field and is absent from this ordered index.
      const result = await entries('work').orderBy('ready').endAt(scheduleKey(now) + ';').limit(limit).get()
      return result.docs.map((row) => row.get('id') as string)
    },
    async list(kind, page) {
      // Scope encoded into a sortable prefix avoids per-combination composite
      // indexes. '#' and '$' are adjacent and outside the base64url alphabet.
      const { model, environment, cursor } = page
      const field = model && environment ? 'byScope' : model ? 'byModel' : environment ? 'byEnvironment' : 'id'
      const prefix = field === 'id' ? '' : scopeKey(page) + '#'
      let query = entries(kind).orderBy(field)
      if (cursor) query = query.startAfter(prefix + cursor)
      else if (prefix) query = query.startAt(prefix)
      if (prefix) query = query.endBefore(scopeKey(page) + '$')
      const result = await query.limit(page.limit!).get()
      return result.docs.map((row) => row.get('body') as string)
    },
    atomic(work) {
      return db.runTransaction((tx) => work({
        async read(kind, id) {
          return (await tx.get(document(kind, id))).data() as Entity | undefined ?? null
        },
        async event(key) {
          const row = await tx.get(outbox.doc(key))
          return row.exists ? JSON.parse(row.get('body')) as Envelope : null
        },
        write(row, envelope) {
          tx.set(document(row.kind, row.id), documentFields(row))
          if (envelope) tx.create(outbox.doc(envelope.key), {
            body: JSON.stringify(envelope),
            pending: envelope.event.committedAt + ':' + envelope.key,
            scopes: scopeKeys(row),
          })
        },
        async conflict(item) {
          const ref = conflicts.doc(item.key)
          if (!(await tx.get(ref)).exists) tx.create(ref, quarantine(item))
        },
      }), { maxAttempts: 5 })
    },
    async events(limit, reconcile, cursor) {
      let query = reconcile ? outbox.orderBy(FieldPath.documentId()) : outbox.where('pending', '>', '').orderBy('pending')
      if (cursor) query = query.startAfter(cursor)
      const result = await query.limit(limit).get()
      return result.docs.map((row) => ({ ...JSON.parse(row.get('body')) as Envelope, pending: !!row.get('pending') }))
    },
    async acknowledge(done, issues) {
      const ack = { pending: '', scopes: [] }
      if (!issues.length) {
        const batch = db.batch()
        for (const key of done) batch.update(outbox.doc(key), ack)
        await batch.commit()
        return
      }
      // Preserve the original detection time even on concurrent reconciliation.
      await db.runTransaction(async tx => {
        const existing = await tx.getAll(...issues.map(item => conflicts.doc(item.key)))
        for (const key of done) tx.update(outbox.doc(key), ack)
        for (const [i, item] of issues.entries()) {
          if (!existing[i].exists) tx.create(existing[i].ref, quarantine(item))
          tx.update(outbox.doc(sha256(item.eventId)), ack)
        }
      })
    },
    async pending(scopes) {
      if (scopes.length > 30) {
        return db.runTransaction(async tx => {
          let pending = 0, quarantined = 0
          for (const group of countGroups(scopes)) {
            const keys = group.scopes.map(scopeKey)
            const [first, second] = await Promise.all([outbox, conflicts].map(collection =>
              tx.get(collection.where('scopes', 'array-contains-any', keys).count()),
            ))
            pending += group.sign * first.data().count
            quarantined += group.sign * second.data().count
          }
          return { pending, quarantined }
        }, { readOnly: true })
      }
      const keys = [...new Set(scopes.map(scopeKey))]
      const [first, second] = await Promise.all([outbox, conflicts].map((collection) =>
        collection.where('scopes', 'array-contains-any', keys).count().get(),
      ))
      return { pending: first.data().count, quarantined: second.data().count }
    },
    async oldestPendingAt() {
      const rows = await outbox.where('pending', '>', '').orderBy('pending').select('pending').limit(1).get()
      const key = rows.docs[0]?.get('pending') as string | undefined
      // The index contains an ISO timestamp followed by ':' and the event key.
      return key ? key.slice(0, key.lastIndexOf(':')) : null
    },
    close: () => db.terminate(),
  }
}

function rawEvent(event: CatalogEvent) {
  return {
    event_id: event.eventId, entity_id: event.id, revision: event.revision, kind: event.kind,
    model: event.model, environment: event.environment, committed_at: event.committedAt,
    payload_hash: event.payloadHash, event_json: eventJson(event),
  }
}

export function bigQueryCatalog(config: CloudConfig, client: BigQuery): Catalog {
  const table = client.dataset(config.dataset, { projectId: config.catalogProject }).table('wb_raw_v1')
  const prefix = config.catalogProject + '.' + config.dataset + '.'
  const query = async (sql: string, params: Record<string, string | string[] | number>) => {
    const [rows] = await client.query({
      query: sql, params, location: config.location,
      maximumBytesBilled: config.maximumBytesBilled ?? '1073741824',
      jobTimeoutMs: 60000, useLegacySql: false,
    })
    return rows as Record<string, unknown>[]
  }
  return {
    async lookup(events) {
      const rows = await query(`
        SELECT DISTINCT r.event_id, c.payload_hash
        FROM \`${prefix}wb_raw_v1\` r
        LEFT JOIN \`${prefix}wb_canonical_v1\` c USING(event_id)
        WHERE r.event_id IN UNNEST(@ids)
      `, { ids: events.map((event) => event.eventId) })
      return new Map(rows.map((row) => [String(row.event_id), row.payload_hash === null ? null : String(row.payload_hash)]))
    },
    async append(events) {
      // Stay below the streaming request cap even for large artifact inventories.
      let buffer: ReturnType<typeof rawEvent>[] = []
      let bytes = 0
      const flush = async () => {
        if (!buffer.length) return
        await table.insert(buffer, { createInsertId: false, partialRetries: 2 })
        buffer = []
        bytes = 0
      }
      for (const event of events) {
        const row = rawEvent(event)
        const size = Buffer.byteLength(JSON.stringify(row))
        if (bytes + size > 6 * 1024 * 1024) await flush()
        buffer.push(row)
        bytes += size
      }
      await flush()
    },
    async history<T>(filters: HistoryQuery) {
      const { where, params, limit } = historyConditions(filters)
      const view = filters.current ? 'wb_current_v1' : 'wb_canonical_v1'
      const rows = await query(`SELECT event_json,payload_hash FROM \`${prefix}${view}\` ${where}
        ORDER BY committed_iso DESC,event_id DESC LIMIT @bound`, { ...params, bound: limit + 1 })
      return historyPage<T>(rows, limit, filters)
    },
  }
}

export function openCloud(config: CloudConfig): { authority: Authority; catalog: Catalog } {
  for (const project of [config.project, config.catalogProject, config.queryProject]) {
    if (!project || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) throw Error('Specify a valid GCP project ID.')
  }
  if (!config.dataset || !/^[A-Za-z_][A-Za-z0-9_]{0,1023}$/.test(config.dataset) ||
      !config.location || !/^[A-Za-z0-9-]+$/.test(config.location) ||
      (config.maximumBytesBilled !== undefined && !/^[1-9][0-9]{0,17}$/.test(config.maximumBytesBilled))) {
    throw Error('Invalid BigQuery catalog configuration.')
  }
  const db = new Firestore({ projectId: config.project, databaseId: config.database ?? '(default)' })
  const client = new BigQuery({ projectId: config.queryProject, location: config.location })
  return { authority: firestoreAuthority(db), catalog: bigQueryCatalog(config, client) }
}
