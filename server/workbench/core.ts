import { createHash, randomUUID } from 'node:crypto'
import { monthlyRefs } from './monthlyContract'
import type { MonthlyRef } from '../../src/monthlyReports'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import type { Store, StoreConfig } from '../catalog/types'
import type { Catalog, Run } from '../../src/corporate'
export const appRoot = resolve(import.meta.dirname, '../..')
export type Context = {
  store: Store
  mode: 'local' | 'cloud'
  root: string
  catalog: Catalog
  authFile?: string
  healthpipe: string
  monthlyReports?: MonthlyRef[]
}
export function options() {
  const mode = process.env.WB_MODE
  if (mode !== 'local' && mode !== 'cloud')
    throw Error('Set WB_MODE to cloud or explicitly select local mode.')
  if (mode === 'local' && (process.env.NODE_ENV === 'production' || process.env.K_SERVICE ||
      process.env.CLOUD_RUN_JOB || process.env.CLOUD_RUN_WORKER_POOL || process.env.WB_STORE))
    throw Error('Local development cannot run in production or with a configured cloud store.')
  if (mode === 'cloud' && ['FIRESTORE_EMULATOR_HOST', 'BIGQUERY_EMULATOR_HOST', 'STORAGE_EMULATOR_HOST',
      'PUBSUB_EMULATOR_HOST'].some(key => process.env[key]))
    throw Error('Cloud mode requires real GCP services. Remove emulator settings.')
  const root = resolve(process.env.WB_ROOT || resolve(homedir(), '.model-lifecycle', 'workbench'))
  const config: StoreConfig =
    mode === 'local'
      ? { kind: 'sqlite', path: resolve(root, 'operations.sqlite') }
      : JSON.parse(process.env.WB_STORE || '{}')
  if (config.kind !== (mode === 'local' ? 'sqlite' : 'cloud'))
    throw Error('WB_STORE must configure Firestore and BigQuery.')
  const catalog =
    config.kind === 'cloud'
      ? {
          project: config.catalogProject,
          dataset: config.dataset,
          location: config.location,
          queryProject: config.queryProject,
        }
      : { project: 'local', dataset: 'catalog', location: 'SQLite', queryProject: 'local' }
  const authFile = process.env.WB_AUTH_FILE
  if (mode === 'cloud' && !authFile) throw Error('Cloud requires WB_AUTH_FILE.')
  return {
    mode: mode as Context['mode'],
    root,
    catalog,
    config,
    authFile,
    monthlyReports: mode === 'cloud' ? monthlyRefs.parse(JSON.parse(process.env.WB_MONTHLY_REPORTS || '[]')) : [],
    healthpipe: resolve(process.env.HEALTHPIPE_ROOT || '../vertex-ai-pipelines'),
  }
}
export const now = () => new Date().toISOString()
export const uid = () => randomUUID()
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  )
}
export const digest = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex')
export const scope = (r: Run) => ({ model: r.model, environment: r.environment })
export function note(r: Run, message: string) {
  r.timeline.push({ at: now(), message })
}
export class Problem extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message)
  }
}
export function ensure(value: unknown, message: string, status = 400): asserts value {
  if (!value) throw new Problem(message, status)
}
export const describe = (e: unknown) =>
  (e instanceof Error ? e.message : 'Unexpected failure')
    .replace(/(Bearer\s+|ya29\.|[?&](?:X-Goog-[^=]+|access_token)=)\S+/gi, '[redacted]')
    .slice(0, 600)
export function safeData(value: unknown) {
  ensure(
    !/(?:-----BEGIN [^"]*PRIVATE KEY|[?&](?:x-goog-|signature=|token=|access_token=)|Bearer\s+\S+|ya29\.|:\/\/[^/" ]+@|"(?:password|access_token|private_key|secret|token|credentials)"\s*:)/i.test(
      JSON.stringify(value),
    ),
    'Remove credentials, private keys and temporary URLs. Use a secret reference.',
  )
}
export async function all<T extends { id: string }>(
  store: Store,
  kind: string,
  scope?: { model: string; environment: string },
) {
  const items: T[] = []
  do {
    const rows = await store.list<T>(kind, { ...scope, limit: 500, cursor: items.at(-1)?.id })
    items.push(...rows)
    if (rows.length < 500) return items
  } while (true)
}
