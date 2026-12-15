import { useSyncExternalStore } from 'react'

export const titles = {
  portfolio: 'Portfolio',
  overview: 'Model overview',
  family: 'Model families',
  models: 'Models',
  data: 'Data',
  source: 'Source Data',
  runs: 'Runs & comparisons',
  run: 'Run details',
  train: 'New training run',
  promotions: 'Promotions & approvals',
  pipelines: 'Pipeline connections',
  resources: 'Resources & settings',
} as const
export type Section = keyof typeof titles
export type Scope = { model?: string; environment?: string }
export type Destination = Scope & { id?: string; dataset?: string; source?: string; retry?: string; filter?: string; month?: string; feed?: string; study?: string; rule?: string; cutoff?: string; constraint?: string }
export type Route = Destination & { page: Section }

export function href(page: Section, { model, environment, id, dataset, source, retry, filter, month, feed, study, rule, cutoff, constraint }: Destination = {}) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries({ model, environment, id, dataset, source, retry, filter, month, feed, study, rule, cutoff, constraint })) {
    if (value) query.set(key, value)
  }
  return '#/workbench/' + page + (query.size ? '?' + query : '')
}

export function go(page: Section, context?: Destination) {
  location.hash = href(page, context)
}

export function parseHash(hash: string): Route {
  const [path, query] = hash.split('?', 2)
  const segment = path.split('/')[2]
  const page = Object.hasOwn(titles, segment) ? segment as Section : 'portfolio'
  const p = new URLSearchParams(query)
  return {
    page, model: p.get('model') || undefined, environment: p.get('environment') || undefined,
    id: p.get('id') || undefined, dataset: p.get('dataset') || undefined, source: p.get('source') || undefined,
    retry: p.get('retry') || undefined, filter: p.get('filter') || undefined, month: p.get('month') || undefined,
    feed: p.get('feed') || undefined,
    ...(p.has('study') && { study: p.get('study') || undefined, rule: p.get('rule') || undefined, cutoff: p.get('cutoff') || undefined }),
    ...(p.has('study') && p.has('constraint') && { constraint: p.get('constraint') ?? '' }),
  }
}

const subscribe = (callback: () => void) => {
  window.addEventListener('hashchange', callback)
  return () => window.removeEventListener('hashchange', callback)
}
export function useRoute() {
  const hash = useSyncExternalStore(subscribe, () => location.hash)
  return parseHash(hash)
}
