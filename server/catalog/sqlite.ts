import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { HistoryQuery, Scope } from './types'
import {
  type Authority, type Batch, type Catalog, type Conflict, type Entity, type Envelope,
  countGroups, eventJson, historyConditions, historyPage, identifier, sha256,
} from './common'

// SQLite's busy timeout protects separate processes. Queue writers in this process
// as well so an asynchronous transaction never blocks its own event loop.
const writers = new Map<string, Promise<void>>()
async function locked<T>(path: string, db: DatabaseSync, work: () => Promise<T>): Promise<T> {
  const previous = writers.get(path) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((resolve) => { release = resolve })
  writers.set(path, next)
  await previous
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = await work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } finally {
    release()
    if (writers.get(path) === next) writers.delete(path)
  }
}

const scheduled = "MAX(COALESCE(json_extract(body,'$.due'),0),COALESCE(json_extract(body,'$.until'),0))"
const active = "kind='work' AND COALESCE(json_extract(body,'$.done'),0)=0"
const ddl = `
  PRAGMA busy_timeout=10000;
  PRAGMA journal_mode=WAL;
  PRAGMA synchronous=FULL;
  CREATE TABLE IF NOT EXISTS wb_entities_v1 (
    kind TEXT, id TEXT, revision INTEGER NOT NULL, model TEXT, environment TEXT, body TEXT NOT NULL,
    PRIMARY KEY (kind, id)
  );
  CREATE INDEX IF NOT EXISTS wb_scope_v1 ON wb_entities_v1(kind,model,environment,id);
  CREATE INDEX IF NOT EXISTS wb_model_v1 ON wb_entities_v1(kind,model,id);
  CREATE INDEX IF NOT EXISTS wb_environment_v1 ON wb_entities_v1(kind,environment,id);
  CREATE INDEX IF NOT EXISTS wb_due_v1 ON wb_entities_v1(${scheduled},id) WHERE ${active};
  CREATE TABLE IF NOT EXISTS wb_outbox_v1 (
    key TEXT PRIMARY KEY, model TEXT, environment TEXT, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending'
  );
  CREATE INDEX IF NOT EXISTS wb_pending_v1 ON wb_outbox_v1(status,model,environment);
  CREATE TABLE IF NOT EXISTS wb_conflicts_v1 (
    key TEXT PRIMARY KEY, model TEXT, environment TEXT, body TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS wb_raw_v1 (
    event_id TEXT, payload_hash TEXT, committed_iso TEXT, kind TEXT, entity_id TEXT,
    revision INTEGER, model TEXT, environment TEXT, event_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS wb_lookup_v1 ON wb_raw_v1(event_id);
  CREATE INDEX IF NOT EXISTS wb_revision_v1 ON wb_raw_v1(kind,entity_id,revision);
  CREATE VIEW IF NOT EXISTS wb_canonical_v1 AS
    WITH conflicts AS (
      SELECT event_id FROM wb_raw_v1 GROUP BY event_id
      HAVING COUNT(DISTINCT payload_hash) <> 1 OR MIN(
        CASE WHEN json_valid(event_json) THEN
          payload_hash = wb_hash(event_json)
          AND json_extract(event_json,'$.schemaVersion') IS 1
          AND json_extract(event_json,'$.eventId') IS event_id
          AND json_extract(event_json,'$.kind') IS kind
          AND json_extract(event_json,'$.id') IS entity_id
          AND json_extract(event_json,'$.revision') IS revision
          AND json_extract(event_json,'$.model') IS model
          AND json_extract(event_json,'$.environment') IS environment
          AND json_extract(event_json,'$.committedAt') IS committed_iso
        ELSE 0 END
      ) <> 1
    ), collisions AS (
      SELECT kind,entity_id,revision FROM wb_raw_v1 GROUP BY kind,entity_id,revision
      HAVING COUNT(DISTINCT event_id) <> 1
    )
    SELECT r.* FROM wb_raw_v1 r
    WHERE event_id NOT IN (SELECT event_id FROM conflicts)
      AND NOT EXISTS (SELECT 1 FROM collisions c
                      WHERE r.kind=c.kind AND r.entity_id=c.entity_id AND r.revision=c.revision)
    GROUP BY event_id;
  CREATE VIEW IF NOT EXISTS wb_current_v1 AS
    SELECT c.* FROM wb_canonical_v1 c
    WHERE revision = (SELECT MAX(r.revision) FROM wb_raw_v1 r
                      WHERE r.kind=c.kind AND r.entity_id=c.entity_id);
`

function scopeFilter(scope: Scope) {
  let filter = ''
  const args: string[] = []
  for (const key of ['model', 'environment'] as const) {
    if (scope[key] !== undefined) {
      filter += ' AND ' + key + '=?'
      args.push(identifier(scope[key]))
    }
  }
  return { filter, args }
}

export function openSQLite(filename: string): { authority: Authority; catalog: Catalog } {
  const path = filename === ':memory:' ? filename : resolve(filename)
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  db.function('wb_hash', { deterministic: true }, (value) => sha256(String(value)))
  db.exec(ddl)
  const read = async (kind: string, id: string) => {
    const row = db.prepare('SELECT * FROM wb_entities_v1 WHERE kind=? AND id=?').get(kind, id)
    return row ? row as unknown as Entity : null
  }
  const conflict = (item: Conflict) => {
    db.prepare('INSERT OR IGNORE INTO wb_conflicts_v1 VALUES(?,?,?,?)')
      .run(item.key, item.model, item.environment, JSON.stringify(item))
  }
  const batch: Batch = {
    read,
    async event(key) {
      const row = db.prepare('SELECT body FROM wb_outbox_v1 WHERE key=?').get(key)
      return row ? JSON.parse(String(row.body)) : null
    },
    write({ kind, id, revision, model, environment, body }, envelope) {
      db.prepare('INSERT OR REPLACE INTO wb_entities_v1 VALUES(?,?,?,?,?,?)')
        .run(kind, id, revision, model, environment, body)
      if (envelope) db.prepare('INSERT INTO wb_outbox_v1(key,model,environment,body) VALUES(?,?,?,?)')
        .run(envelope.key, model, environment, JSON.stringify(envelope))
    },
    conflict,
  }
  const authority: Authority = {
    read,
    async due(now, limit) {
      return db.prepare(`SELECT id FROM wb_entities_v1 INDEXED BY wb_due_v1 WHERE ${active} AND ${scheduled} <= ?
        ORDER BY ${scheduled},id LIMIT ?`).all(now, limit).map((row) => String(row.id))
    },
    async list(kind, page) {
      const { filter, args } = scopeFilter(page)
      return db.prepare(`SELECT body FROM wb_entities_v1 WHERE kind=? AND id>? ${filter} ORDER BY id LIMIT ?`)
        .all(kind, page.cursor ?? '', ...args, page.limit!).map((row) => String(row.body))
    },
    atomic: (work) => locked(path, db, () => work(batch)),
    async events(limit, reconcile, cursor) {
      const sql = reconcile
        ? 'SELECT body,status FROM wb_outbox_v1 WHERE key>? ORDER BY key LIMIT ?'
        : "SELECT body,status FROM wb_outbox_v1 WHERE status='pending' ORDER BY rowid LIMIT ?"
      return db.prepare(sql).all(...(reconcile ? [cursor ?? '', limit] : [limit]))
        .map((row) => ({ ...JSON.parse(String(row.body)) as Envelope, pending: row.status === 'pending' }))
    },
    acknowledge(done, conflicts) {
      return locked(path, db, async () => {
        const update = db.prepare('UPDATE wb_outbox_v1 SET status=? WHERE key=?')
        for (const key of done) update.run('projected', key)
        for (const item of conflicts) {
          conflict(item)
          update.run('quarantined', sha256(item.eventId))
        }
      })
    },
    async pending(scopes) {
      const snapshot = scopes.length > 30
      if (snapshot) db.exec('SAVEPOINT wb_counts')
      try {
        let pending = 0, quarantined = 0
        for (const group of countGroups(scopes)) {
          const parts = group.scopes.map(scopeFilter)
          const filter = ' AND (' + parts.map((part) => '(1' + part.filter + ')').join(' OR ') + ')'
          const args = parts.flatMap((part) => part.args)
          const count = (query: string) => group.sign * Number(db.prepare(query + filter).get(...args)!.n)
          pending += count("SELECT COUNT(*) n FROM wb_outbox_v1 WHERE status='pending'")
          quarantined += count('SELECT COUNT(*) n FROM wb_conflicts_v1 WHERE 1')
        }
        return { pending, quarantined }
      } finally {
        if (snapshot) db.exec('RELEASE wb_counts')
      }
    },
    async oldestPendingAt() {
      const row = db.prepare(`SELECT json_extract(body,'$.event.committedAt') AS at
        FROM wb_outbox_v1 WHERE status='pending' ORDER BY rowid LIMIT 1`).get()
      return row ? String(row.at) : null
    },
    async close() { db.close() },
  }
  const catalog: Catalog = {
    async lookup(events) {
      const params = events.map(() => '?').join(',')
      const rows = db.prepare(`
        SELECT DISTINCT r.event_id,c.payload_hash FROM wb_raw_v1 r
        LEFT JOIN wb_canonical_v1 c USING(event_id) WHERE r.event_id IN (${params})
      `).all(...events.map((event) => event.eventId))
      return new Map(rows.map((row) => [String(row.event_id), row.payload_hash === null ? null : String(row.payload_hash)]))
    },
    append(events) {
      return locked(path, db, async () => {
        const insert = db.prepare('INSERT INTO wb_raw_v1 VALUES(?,?,?,?,?,?,?,?,?)')
        for (const event of events) {
          const { eventId, payloadHash, committedAt, kind, id, revision, model, environment } = event
          insert.run(eventId, payloadHash, committedAt, kind, id, revision, model, environment, eventJson(event))
        }
      })
    },
    async history<T>(query: HistoryQuery) {
      const { where, params, limit } = historyConditions(query)
      const view = query.current ? 'wb_current_v1' : 'wb_canonical_v1'
      const rows = db.prepare(`SELECT event_json,payload_hash FROM ${view} ${where}
        ORDER BY committed_iso DESC,event_id DESC LIMIT @bound`).all({ ...params, bound: limit + 1 })
      return historyPage<T>(rows, limit, query)
    },
  }
  return { authority, catalog }
}
