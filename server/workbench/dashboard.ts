import type {
  Binding,
  Champion,
  Configuration,
  DashboardResponse,
  Dataset,
  Model,
  Pipeline,
  Profile,
  Run,
  State,
} from '../../src/corporate'
import { changes } from '../catalog/changes'
import { scopeUnion } from '../catalog/common'
import type { Store } from '../catalog'
import { can, type Principal } from './auth'
import { configuration, defaults } from './config'
import { all, digest, type Context } from './core'

// Keep promotion paths legible. Cyclic routes retain stable ID order.
function profileOrder(profiles: Profile[]) {
  const ordered: Profile[] = [],
    pending = new Set(profiles)
  while (pending.size) {
    const next = [...pending].filter((p) => ![...pending].some((q) => q.destinations.includes(p.id)))
    if (!next.length) return [...ordered, ...pending]
    for (const p of next) {
      ordered.push(p)
      pending.delete(p)
    }
  }
  return ordered
}
// Normalize grants once. Exact pairs covered by a wildcard are redundant.
function access(actor: Principal) {
  const input = actor.roles.map(({ model, environment }) => ({
    model: model === '*' ? undefined : model,
    environment: environment === '*' ? undefined : environment,
  }))
  return { actor, ...scopeUnion(input) }
}

type Access = ReturnType<typeof access>

async function synchronization(store: Store, grants: Access) {
  if (grants.global) return store.pending()
  const { scopes, models, environments } = grants
  if (models.size && environments.size && models.size + environments.size > 30)
    return store.pendingUnion(scopes)
  const total = { pending: 0, quarantined: 0 }
  for (let i = 0; i < scopes.length; i += 30) {
    const counts = await store.pending(scopes.slice(i, i + 30))
    total.pending += counts.pending
    total.quarantined += counts.quarantined
  }
  return total
}

async function batches<T>(items: T[], work: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += 8) await Promise.all(items.slice(i, i + 8).map(work))
}
const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id === b.id ? 0 : 1)

// Push scoped reads down to the indexed authority. Recheck the body even if
// an obsolete index or an inconsistent import returned an unauthorized record.
async function scoped<T extends { id: string; model: string; environment: string }>(
  store: Store,
  grants: Access,
  kind: string,
) {
  if (grants.global) return all<T>(store, kind)
  const records = new Map<string, T>()
  await batches(grants.scopes, async (scope) => {
    let cursor: string | undefined
    while (true) {
      const page: T[] = await store.list<T>(kind, { ...scope, limit: 500, cursor })
      for (const row of page) if (can(grants.actor, row.model, row.environment)) records.set(row.id, row)
      if (page.length < 500) return
      const next = page.at(-1)?.id
      if (!next || (cursor && next <= cursor)) throw Error('Dashboard record cursor did not advance.')
      cursor = next
    }
  })
  return [...records.values()].sort(byId)
}

async function selected<T extends { id: string }>(store: Store, kind: string, ids: Set<string>) {
  const rows: T[] = []
  await batches([...ids], async (id) => {
    const row = await store.get<T>(kind, id)
    if (row?.id === id) rows.push(row)
  })
  return rows.sort(byId)
}

async function settings(
  ctx: Context,
  grants: Access,
  runs?: Promise<Run[]>,
  requested: string[] = [],
): Promise<Configuration> {
  if (grants.global) {
    const c = await configuration(ctx)
    return { ...c, profiles: profileOrder(c.profiles) }
  }
  const [bindings, datasets] = await Promise.all([
    scoped<Binding>(ctx.store, grants, 'binding'),
    scoped<Dataset>(ctx.store, grants, 'dataset'),
  ])
  const ids = new Set(bindings.map((b) => b.pipeline))
  // A scoped export may include an integration used by an older authorized run.
  if (!runs && requested.some((id) => !ids.has(id))) runs = scoped<Run>(ctx.store, grants, 'run')
  if (runs) {
    for (const run of await runs) {
      const id = run.resolved?.pipeline?.id
      if (id) ids.add(id)
    }
  }
  const [models, profiles, pipelines] = await Promise.all([
    selected<Model>(ctx.store, 'model', new Set([...grants.models, ...bindings.map((b) => b.model)])),
    selected<Profile>(
      ctx.store,
      'profile',
      new Set([...grants.environments, ...bindings.map((b) => b.profile)]),
    ),
    selected<Pipeline>(ctx.store, 'pipeline', ids),
  ])
  return { models, profiles: profileOrder(profiles), bindings, datasets, pipelines }
}

export function visibleConfiguration(ctx: Context, actor: Principal, pipelineIds: string[]) {
  return settings(ctx, access(actor), undefined, pipelineIds)
}

export async function state(ctx: Context, a: Principal): Promise<State> {
  const grants = access(a)
  const records = scoped<Run>(ctx.store, grants, 'run')
  const [config, runs, champions, sync] = await Promise.all([
    settings(ctx, grants, records),
    records,
    scoped<Champion>(ctx.store, grants, 'champion'),
    synchronization(ctx.store, grants),
  ])
  return {
    ...config,
    monthlyReports: ctx.monthlyReports?.filter(ref=>config.bindings.some(binding=>
      binding.model===ref.model && binding.environment===ref.environment &&
      config.datasets.some(d=>d.id===binding.dataset && d.sensitivity==='synthetic' && d.dataProject===ref.dataProject))),
    runs: runs.sort((x, y) => y.createdAt.localeCompare(x.createdAt) || y.id.localeCompare(x.id)),
    champions,
    sync,
    actor: a.id,
    roles: a.roles,
    catalog: ctx.catalog,
    mode: ctx.mode,
    defaults,
  }
}

// A cursor is only an invalidation hint. Reauthorize the request and the actual
// records every time. No container affinity, browser storage or sticky sessions.
export async function dashboard(ctx: Context, a: Principal, since?: string): Promise<DashboardResponse> {
  const audience = digest([1, a, ctx.mode, ctx.catalog, defaults, ctx.monthlyReports]) + '.'
  const position =
    since?.startsWith(audience) && since.length < 256 ? since.slice(audience.length) : undefined
  const journal = await changes(ctx.store, position)
  const cursor = audience + journal.cursor
  if (!journal.changed) return { ...(await state(ctx, a)), cursor }

  const runs: Run[] = []
  const champions: Champion[] = []
  const refs = journal.changed.filter((h) => !h.model || !h.environment || can(a, h.model, h.environment))
  const [records, sync] = await Promise.all([
    Promise.all(refs.map((h) => ctx.store.get<Run | Champion>(h.kind, h.id))),
    synchronization(ctx.store, access(a)),
  ])
  for (const record of records) {
    if (!record || !can(a, record.model, record.environment)) continue
    if ('operationId' in record) runs.push(record)
    else champions.push(record)
  }
  // On a new scoped run, a previously unbound pipeline can become visible.
  const ids = new Set(can(a, '*', '*') ? [] : runs.map((r) => r.resolved?.pipeline?.id).filter(Boolean))
  const pipelines = await selected<Pipeline>(ctx.store, 'pipeline', ids)
  return { partial: true, cursor, sync, runs, champions, pipelines }
}
