import { activeBinding } from './bindings'
import { activePolicy, byId, type Database, type Project } from './types'

export const hospitalizationFamily = 'Hospitalization Risk'
export const admissionOutcome = 'All-cause admission'
export const hospitalHorizons = [30, 60, 90] as const

export function familyPath(name: string): string {
  return '#/families/' + encodeURIComponent(name)
}

export type ProjectNames = Pick<Project, 'name' | 'family' | 'outcome'>

export function resolveProjectNames(
  db: Database,
  input: ProjectNames & { horizon: number },
  editingId?: string,
): ProjectNames {
  const name = input.name.trim()
  const family = input.family?.trim() || undefined
  const outcome = input.outcome?.trim() || undefined
  if (!name) throw Error('Enter a project name.')
  if (Boolean(family) !== Boolean(outcome)) throw Error('Enter both a model family and an outcome.')
  const siblings = db.projects.filter(
    (p) => p.id !== editingId && family && p.family?.toLowerCase() === family.toLowerCase(),
  )
  const sameOutcome = siblings.filter((p) => p.outcome?.toLowerCase() === outcome?.toLowerCase())
  if (sameOutcome.some((p) => p.horizon === input.horizon))
    throw Error('This family already has a model for that outcome and horizon.')
  return { name, family: siblings[0]?.family ?? family, outcome: sameOutcome[0]?.outcome ?? outcome }
}

export function updateProjectNames(
  db: Database,
  id: string,
  original: ProjectNames,
  changes: ProjectNames,
) {
  const project = byId(db.projects, id)
  const names = resolveProjectNames(db, { ...changes, horizon: project.horizon }, id)
  const matches = (other: ProjectNames) =>
    project.name === other.name && project.family === other.family && project.outcome === other.outcome
  if (matches(names)) return
  if (!matches(original))
    throw Error('The names changed in another tab. Reopen Edit names to see the current values.')
  Object.assign(project, names)
}

export function bundledHorizon(projectId: string) {
  return hospitalHorizons.find(days => projectId === 'hospitalization-' + days + 'd')
}

export function receiptPath(projectId: string) {
  const input = activeBinding('dev').horizons[projectId]
  if (!input) throw Error('This project requires its own registration receipt.')
  return input.url
}

export function predictionQuestion(p: Project) {
  return p.outcome ? p.horizon + '-day ' + p.outcome.toLowerCase() : p.name
}

export function evaluationPredictors(db: Database, projects: Project[]) {
  const groups = new Map<string, { columns: string[]; horizons: number[] }>()
  for (const project of projects) {
    const policy = activePolicy(db, project)
    const evaluation = db.evaluations.find((e) => e.projectId === project.id && e.id === policy.evaluationId)
    const dataset = db.datasets.find((d) => d.projectId === project.id && d.id === evaluation?.datasetId)
    if (!dataset) continue
    const columns = (dataset.published?.features ??
      dataset.schema.filter((c) => c.role === 'feature').map((c) => c.name)).toSorted()
    if (!columns.length) continue
    const key = JSON.stringify(columns)
    const group = groups.get(key)
    if (group) group.horizons.push(project.horizon)
    else groups.set(key, { columns, horizons: [project.horizon] })
  }
  return [...groups.values()]
}

type Named = { name: string; family?: string; horizon: number }
const days = (horizon: number) => horizon + (horizon === 1 ? ' day' : ' days')
const statesHorizon = (p: Named) =>
  new RegExp('(^|\\D)' + p.horizon + '(-| )days?\\b', 'i').test(p.name)
/** Project name with its horizon, so sibling horizons in a family never share a label. */
export function projectLabel(p: Named): string {
  return p.family && !statesHorizon(p) ? p.name + ' · ' + days(p.horizon) : p.name
}
/** Breadcrumb under the family crumb: the horizon alone when the name only repeats the family. */
export function projectCrumb(p: Named): string {
  if (p.family && (p.name === p.family || p.name === p.family + ' · ' + days(p.horizon)))
    return p.horizon + '-day model'
  return projectLabel(p)
}
