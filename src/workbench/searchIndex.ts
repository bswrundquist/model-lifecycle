import type { State } from '../corporate'
import { href, titles, type Scope, type Section } from './navigation'
import { inScope, labelFor, runLink, summarize } from './lifecycle'

type Result = {
  kind: 'Model' | 'Run' | 'Dataset' | 'Pipeline' | 'Page'
  title: string
  context: string
  url: string
}
const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase().trim()
const pages: Section[] = [
  'portfolio',
  'overview',
  'models',
  'data',
  'source',
  'runs',
  'promotions',
  'pipelines',
  'resources',
  'family',
]
/** Search only records already provided to this session. No text leaves the browser. */
export function findRecords(state: State, scope: Scope, query: string): Result[] {
  const term = normalize(query)
  const words = term.split(/\s+/)
  const ranked: { result: Result; score: number }[] = []
  const add = (result: Result, id: string, keywords = '') => {
    const label = normalize(result.title)
    const key = normalize(id)
    const searchable = [label, key, normalize(result.kind + ' ' + result.context + ' ' + keywords)].join(' ')
    if (term && !words.every((word) => searchable.includes(word))) return
    const score = !term
      ? 0
      : key === term || label === term
        ? 4
        : key.startsWith(term) || label.startsWith(term)
          ? 3
          : key.includes(term) || label.includes(term)
            ? 2
            : 1
    ranked.push({ result, score })
  }
  const selected = state.models.find((m) => m.id === scope.model)
  const locations = () => {
    if (state.monthlyReports?.some((ref) => inScope(ref, scope))) {
      add(
        {
          kind: 'Page',
          title: 'Monthly feeds',
          context: 'Source Data · ' + (selected?.name ?? 'All models'),
          url: href('source', { ...scope, filter: 'monthly' }),
        },
        'monthly',
        'monitoring volume quality drift encounters lab results',
      )
    }
    for (const page of pages) {
      if (page === 'overview' && !selected) continue
      const global = page === 'portfolio' || page === 'family'
      const context = global ? 'All models' : (selected?.name ?? 'All models')
      const destination = page === 'portfolio' ? {} : page === 'family' ? { environment: scope.environment } : scope
      add(
        { kind: 'Page', title: titles[page], context, url: href(page, destination) },
        page,
      )
    }
    const families = new Set(state.models.map(m => m.family))
    for (const name of families) if (name) {
      add({ kind: 'Page', title: name, context: 'Model families',
        url: href('family', { id: name, environment: scope.environment }) }, name, 'family overview')
    }
  }
  if (term) locations()
  for (const m of state.models) {
    // Honor the chosen environment, including an environment with no current binding.
    add(
      {
        kind: 'Model',
        title: m.name,
        context: m.owner + ' · ' + m.target,
        url: href('overview', { model: m.id, environment: scope.environment }),
      },
      m.id,
      [m.family, m.task].join(' '),
    )
  }
  if (term) {
    for (const r of state.runs) {
      add(
        {
          kind: 'Run',
          title: r.resolved.model.name + ' · ' + labelFor(state, r.environment),
          context: summarize(r).label + ' · ' + r.id,
          url: href('run', runLink(r)),
        },
        r.id,
        [
          r.operationId,
          r.resolved.job,
          r.receipt?.selectedModel.id,
          r.resolved.pipeline.name,
          r.resolved.dataset.id,
          r.actor,
        ].join(' '),
      )
    }
    for (const d of state.datasets) {
      add(
        {
          kind: 'Dataset',
          title: d.id,
          context: labelFor(state, d.environment) + ' · ' + d.target,
          url: href('data', { model: d.model, environment: d.environment, id: d.id }),
        },
        d.id,
        d.owner + ' ' + d.fingerprint,
      )
    }
    for (const p of state.pipelines) {
      add(
        {
          kind: 'Pipeline',
          title: p.name,
          context: p.entryPoint + ' · v' + p.revision,
          url: href('pipelines', { id: p.id }),
        },
        p.id,
        p.commit + ' ' + p.adapter,
      )
    }
  }
  return ranked
    .sort((a, b) => b.score - a.score)
    .slice(0, 20)
    .map((item) => item.result)
}
