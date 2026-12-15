import { randomBytes } from 'node:crypto'
import { canonical, sha256, type Batch, type Entity } from './common'
import type { Store } from './types'

// A fixed-size invalidation journal, independent of the outbox. No event payloads,
// credentials, timestamps or actor data. One transaction updates each affected
// shard once, even on configuration imports and multi-record decisions.
export const journalKind = '_dashboard_v1'
const shardCount = 4
const capacity = 64
const configuration = new Set(['model', 'profile', 'binding', 'pipeline', 'dataset'])
type Reference = Pick<Entity, 'id' | 'model' | 'environment'> & { kind: 'run' | 'champion' }
type Hint = (Reference | { kind: 'reset' }) & { token: string }
type Journal = { id: string; rows: Hint[]; rolled: boolean }
const token = () => randomBytes(12).toString('base64url')

export async function journalEntries(batch: Batch, writes: Entity[]): Promise<Entity[]> {
  const pending = new Map<string, Hint[]>()
  // A reset supersedes every other change in this transaction.
  if (writes.some(({ kind }) => configuration.has(kind))) {
    pending.set('0', [{ kind: 'reset', token: token() }])
  } else {
    for (const { kind, id, model, environment } of writes) {
      if (kind !== 'run' && kind !== 'champion') continue
      const shard = String(parseInt(sha256(id).slice(0, 2), 16) % shardCount)
      const entries = pending.get(shard) ?? []
      entries.push({ kind, id, model, environment, token: token() })
      pending.set(shard, entries)
    }
  }
  return Promise.all([...pending].sort(([a], [b]) => a.localeCompare(b)).map(async ([id, entries]) => {
    const old = await batch.read(journalKind, id)
    const journal: Journal = old ? JSON.parse(old.body) : { id, rows: [], rolled: false }
    journal.rows.push(...entries)
    if (journal.rows.length > capacity) {
      journal.rolled = true
      journal.rows = journal.rows.slice(-capacity)
    }
    return {
      kind: journalKind, id, model: null, environment: null,
      revision: (old?.revision ?? 0) + 1, body: canonical(journal),
    }
  }))
}

// Take the bookmark *before* the snapshot. A concurrent write can be repeated
// on the next refresh, but can never fall between the snapshot and its cursor.
export async function changes(store: Store, after?: string): Promise<{ cursor: string; changed: Reference[] | null }> {
  const journals = await store.list<Journal>(journalKind, { limit: shardCount })
  const positions = after?.split('.')
  const heads = Array<string>(shardCount).fill('-')
  const changed = new Map<string, Reference>()
  let reset = positions?.length !== shardCount
  for (const journal of journals) {
    const index = Number(journal.id)
    heads[index] = journal.rows.at(-1)!.token
    const prior = positions?.[index]
    if (reset || prior === heads[index]) continue
    const found = journal.rows.findIndex(row => row.token === prior)
    if (found < 0 && (prior !== '-' || journal.rolled)) {
      reset = true
      continue
    }
    for (const row of journal.rows.slice(found + 1)) {
      if (row.kind === 'reset') { reset = true; break }
      changed.set(row.kind + ':' + row.id, row)
    }
  }
  if (heads.some((head, i) => head === '-' && positions?.[i] !== '-')) reset = true
  return { cursor: heads.join('.'), changed: reset ? null : [...changed.values()] }
}
