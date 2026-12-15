export interface Scope {
  model?: string
  environment?: string
}
export interface MetadataPolicy {
  /** Suppress small cohorts and uncertain counts in projected metric records. */
  minGroupSize?: number
  /** Opt in only after the metadata owner has approved these fields. */
  allowFreeText?: boolean
}
export type StoreConfig = (
  | { kind: 'sqlite'; path: string }
  | {
      kind: 'cloud'
      /** Firestore document authority. */
      project: string
      database?: string
      /** BigQuery placement and billing are independent of execution projects. */
      catalogProject: string
      dataset: string
      location: string
      queryProject: string
      maximumBytesBilled?: string
    }
) & { metadata?: MetadataPolicy }
export type CloudConfig = Extract<StoreConfig, { kind: 'cloud' }>
export interface WriteMeta extends Scope {
  actor?: string
  action?: string
  /** Optional producer ID. Reuse requires identical identity, scope, actor, action and value. */
  eventId?: string
  /** Use only for transient operational indexes such as leases. */
  project?: boolean
}
export interface Transaction {
  get<T>(kind: string, id: string): Promise<T | null>
  put<T>(kind: string, id: string, value: T, meta?: WriteMeta): void
}
export interface Page extends Scope {
  limit?: number
  cursor?: string
}
export interface HistoryQuery extends Page {
  kind?: string
  id?: string
  /** Only the highest committed entity revision. */
  current?: boolean
  since?: string
  until?: string
}
export interface CatalogEvent<T = unknown> {
  schemaVersion: 1
  eventId: string
  kind: string
  id: string
  revision: number
  model: string | null
  environment: string | null
  actor: string
  action: string
  committedAt: string
  payloadHash: string
  value: T
}
export interface HistoryPage<T = unknown> {
  events: CatalogEvent<T>[]
  cursor: string | null
}
export interface Projection {
  projected: number
  replayed: number
  quarantined: number
  cursor: string | null
}
export interface SyncCounts { pending: number; quarantined: number }
export interface StoreDiagnostics extends SyncCounts { oldestPendingAt: string | null }
export interface Store {
  get<T>(kind: string, id: string): Promise<T | null>
  /** Sorted by entity ID, exclusive cursor. Maximum 1,000. */
  list<T>(kind: string, page?: Page): Promise<T[]>
  /** Active work IDs in lease-aware ready time and ID order. Claim inside a transaction. */
  due(now: number, limit?: number): Promise<string[]>
  /** May retry, so never submit jobs, fetch secrets or invoke external effects inside work. */
  transaction<T>(work: (tx: Transaction) => Promise<T> | T): Promise<T>
  /** Reads the canonical projected catalog, never the operational records. */
  history<T = unknown>(query?: HistoryQuery): Promise<HistoryPage<T>>
  /** Union of up to 30 authorized scopes. An empty union counts nothing. */
  pending(scope?: Scope | Scope[]): Promise<SyncCounts>
  /** Consistent count across overlapping wildcard grants larger than one query. */
  pendingUnion(scopes: Scope[]): Promise<SyncCounts>
  /** Worker-only summary. Never expose cross-scope diagnostics through viewer routes. */
  diagnostics(): Promise<StoreDiagnostics>
  project(limit?: number): Promise<Projection>
  reconcile(limit?: number, cursor?: string): Promise<Projection>
  close(): Promise<void>
}
