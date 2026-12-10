import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { activeBinding, devBinding, inputContract, type StageBinding } from '../src/domain/bindings'
import { trainingCapability } from '../src/domain/preflight'
import { byId, type Database, type Project } from '../src/domain/types'
import {
  recipeIdentity,
  registrationSchema,
  reviewedSplit,
  type CatalogEntry,
  type LaunchPurpose,
  type LaunchReceipt,
  type LaunchRecord,
  type PipelineCapability,
  type Registration,
  type TemplateVersion,
  type TrainingRequest,
} from '../src/domain/pipelines'
import provisioned from '../infra/platform/template-dev.json' with { type: 'json' }
import { atomic, database, readShared } from './workspace'

export class PipelineError extends Error {
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message)
  }
}
const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
export function repositories(): string[] {
  return [
    provisioned.pipeline_template.split('/').slice(0, 5).join('/'),
    ...(process.env.ML_PIPELINE_REPOSITORIES || '')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean),
  ]
}
export function templateDigest(uri: string): string {
  const match =
    /^https:\/\/[a-z0-9-]+-kfp\.pkg\.dev\/[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9][a-z0-9-]*\/sha256:([0-9a-f]{64})$/.exec(
      uri,
    )
  if (!match)
    throw new PipelineError(
      'Template URI requires an immutable Artifact Registry sha256 version.',
      400,
    )
  if (!repositories().includes(uri.split('/').slice(0, 5).join('/')))
    throw new PipelineError('Template URI belongs to an unapproved repository.', 400)
  return match[1]
}
function insert(version: TemplateVersion): void {
  database()
    .prepare('INSERT OR IGNORE INTO pipeline_versions(id,body) VALUES(?,?)')
    .run(version.id, JSON.stringify(version))
}
export function seedCatalog(binding = activeBinding('dev')): void {
  const projects = Object.keys(binding.horizons)
  const contracts = projects.map(id => {
    const contract = inputContract(id, binding.horizons[id])
    if (!contract) throw new PipelineError('Missing managed input contract for ' + id)
    return contract
  })
  const digest = binding.template.split(':').at(-1)!
  insert({
    id: 'baseline-' + binding.revision,
    binding: binding.revision,
    name: projects.some(id => binding.horizons[id].target) ? 'Binary classification baseline' : 'Hospitalization baseline',
    family: 'nearest-centroid',
    version: 'v1',
    owner: 'Model Lifecycle',
    source: 'Built-in',
    template: binding.template,
    digest,
    projects,
    horizons: [...new Set(contracts.map(c => c.horizon))],
    targets: [...new Set(contracts.map(c => c.target))],
    inputContract: 'model-lifecycle-model-inputs/v1',
    scorer: 'scoring-v1',
  })
}
export function registerTemplate(input: unknown, db = readShared().db): TemplateVersion {
  const data = registrationSchema.parse(input)
  const digest = templateDigest(data.template)
  for (const project of data.projects) byId(db.projects, project)
  const route = activeBinding('dev')
  const binding = route.revision
  const previous = database().prepare(
    `SELECT body FROM pipeline_versions WHERE json_extract(body,'$.source')='Artifact Registry'
     AND json_extract(body,'$.owner')=? AND json_extract(body,'$.name')=? AND json_extract(body,'$.version')=?`,
  ).all(data.owner, data.name, data.version)
  for (const row of previous) {
    const saved: TemplateVersion = JSON.parse(String(row.body))
    if (!data.projects.every(project => sameProjectRoute(saved.binding, project, route))) continue
    if (!isDeepStrictEqual(saved, { ...saved, ...data }))
      throw new PipelineError('This version already exists. Register a new version for changes.')
    return saved
  }
  const version: TemplateVersion = {
    ...data,
    binding,
    digest,
    source: 'Artifact Registry',
    id: 'template-' + hash(JSON.stringify([binding, data.owner, data.name, data.version])),
  }
  insert(version)
  const saved = database().prepare('SELECT body FROM pipeline_versions WHERE id=?').get(version.id)!
  if (!isDeepStrictEqual(JSON.parse(String(saved.body)), version))
    throw new PipelineError('This version already exists. Register a new version for changes.')
  return version
}
export function contractReason(v: Registration, p: Project): string {
  if (
    !v.projects.includes(p.id) ||
    !v.targets.includes(p.target) ||
    !v.horizons.includes(p.horizon)
  )
    return 'The registered target or horizon differs from this project.'
  if (v.inputContract !== 'model-lifecycle-model-inputs/v1')
    return 'Requires model-lifecycle-model-inputs/v1.'
  if (v.scorer !== 'scoring-v1') return 'Requires the scoring-v1 ROC AUC adapter.'
  return ''
}
/** A registry edit for another project leaves this project's full execution contract intact. */
export function sameProjectRoute(revision: string, project: string, current: StageBinding): boolean {
  if (revision === current.revision) return true
  const original = devBinding(revision)
  if (!original || !original.horizons[project] || !current.horizons[project]) return false
  const projectRoute = ({ revision: _revision, horizons, ...resources }: StageBinding) =>
    ({ resources, input: horizons[project] })
  return isDeepStrictEqual(projectRoute(original), projectRoute(current))
}
export function pipelineCapability(
  db: Database,
  p: Project,
  b = activeBinding('dev'),
): PipelineCapability {
  seedCatalog(b)
  const base = trainingCapability(db, p, b)
  const saved = database()
    .prepare('SELECT version,revision FROM pipeline_defaults WHERE project=?')
    .get(p.id)
  const entries: CatalogEntry[] = []
  const rows = database()
    .prepare(
      `SELECT v.body,v.retired,q.body AS evidence FROM pipeline_versions v
       LEFT JOIN pipeline_qualifications q ON q.version=v.id AND q.project=? ORDER BY v.rowid`,
    )
    .all(p.id)
  for (const row of rows) {
    const v: TemplateVersion = JSON.parse(String(row.body))
    if (!v.projects.includes(p.id)) continue
    const qualification: CatalogEntry['qualification'] = row.evidence
      ? JSON.parse(String(row.evidence))
      : undefined
    if (qualification && !qualification.source && !qualification.error) {
      const launch = getLaunch(qualification.run.split('/').at(-1)!)
      if (launch?.state === 'failed') qualification.error = launch.error
    }
    let reason = contractReason(v, p)
    if (!sameProjectRoute(v.binding, p.id, b))
      reason = 'The Dev binding has changed. Qualify this version on the active route.'
    let status: CatalogEntry['status'] = reason ? 'incompatible' : 'enabled'
    if (row.retired) {
      status = 'retired'
      reason = 'This version was retired.'
    } else if (!reason && v.source !== 'Built-in') {
      if (process.env.ML_DISABLE_TEAM_PIPELINES === '1') {
        status = 'incompatible'
        reason = 'Team launches are disabled by the Dev operator.'
      } else if (!qualification?.source) {
        status = 'draft'
        reason = qualification?.error || 'Requires successful Dev qualification.'
      }
    }
    entries.push({ ...v, status, reason, qualification })
  }
  // Unchanged projects keep one selectable baseline as other projects join the registry.
  const baselines = entries.filter(entry => entry.source === 'Built-in' && entry.status === 'enabled')
  const selectedBaseline = baselines.find(entry => entry.id === saved?.version) ?? baselines[0]
  return {
    ...base,
    entries: entries.filter(entry => !baselines.includes(entry) || entry === selectedBaseline),
    defaultId: saved?.version ? String(saved.version) : null,
    revision: base.revision,
    assignmentRevision: Number(saved?.revision ?? 0),
  }
}
export function setDefault(project: string, version: string | null, revision: number): void {
  atomic(() => {
    const db = readShared().db
    const cap = pipelineCapability(db, byId(db.projects, project))
    if (cap.assignmentRevision !== revision)
      throw new PipelineError('The project default changed. Refresh and choose again.')
    if (version && !cap.entries.some((v) => v.id === version && v.status === 'enabled'))
      throw new PipelineError('Choose an enabled version for this project.')
    database()
      .prepare('INSERT OR REPLACE INTO pipeline_defaults VALUES(?,?,?)')
      .run(project, version, revision + 1)
  })
}
export function retireVersion(version: string): void {
  const result = database()
    .prepare("UPDATE pipeline_versions SET retired=1 WHERE id=? AND id LIKE 'template-%'")
    .run(version)
  if (!result.changes) throw Error('Choose a registered team template.')
}
export function getLaunch(id: string): LaunchRecord | undefined {
  const row = database().prepare('SELECT * FROM pipeline_launches WHERE id=?').get(id)
  if (row)
    return {
      receipt: JSON.parse(String(row.receipt)),
      state: row.state as LaunchRecord['state'],
      output: row.output as LaunchRecord['output'],
      ...(row.error && { error: String(row.error) }),
    }
}
export function trainingReservations(project: string): TrainingRequest[] {
  return database()
    .prepare(
      `SELECT json_extract(receipt,'$.request') AS request FROM pipeline_launches
       WHERE state='reserved' AND json_extract(receipt,'$.kind')='train'
       AND json_extract(receipt,'$.request.project')=? ORDER BY rowid DESC`,
    )
    .all(project)
    .map((row) => JSON.parse(String(row.request)) as TrainingRequest)
}
export function updateLaunch(
  id: string,
  state: Exclude<LaunchRecord['state'], 'reserved'>,
  output: LaunchRecord['output'],
  error?: string,
): void {
  // Concurrent observers can finish out of order. Keep terminal state and verified evidence.
  database()
    .prepare(
      `UPDATE pipeline_launches SET state=?,output=?,error=? WHERE id=?
      AND (state IN ('reserved','submitted') OR state='running' AND ? IN ('running','completed','failed')
        OR state='completed' AND ?='completed' AND output!='verified')`,
    )
    .run(state, output, error ?? null, id, state, state)
}
export function resolveLaunch(
  request: TrainingRequest,
  kind: LaunchPurpose = 'train',
  options: { experiment?: string; parameters?: Record<string, number> } = {},
): LaunchReceipt {
  const prior = getLaunch(request.id)
  if (prior) {
    if (
      prior.receipt.kind !== kind ||
      !isDeepStrictEqual(prior.receipt.request, request) ||
      prior.receipt.experiment !== options.experiment ||
      (options.parameters !== undefined &&
        !isDeepStrictEqual(prior.receipt.parameters, options.parameters))
    )
      throw new PipelineError('This request ID already identifies another selection or split.')
    return prior.receipt
  }
  const db = readShared().db,
    p = byId(db.projects, request.project),
    b = activeBinding('dev')
  const capability = pipelineCapability(db, p, b)
  const { id, version, ...review } = request
  if (!capability.ready || !isDeepStrictEqual(reviewedSplit(capability, p.id), review))
    throw new PipelineError(
      capability.reason || 'Training context changed. Review the current split and policy.',
    )
  const v = capability.entries.find((e) => e.id === version)
  if (!v || !(v.status === 'enabled' || (kind === 'qualification' && v.status === 'draft')))
    throw new PipelineError(v?.reason || 'Select a compatible, enabled version.')
  const receipt: LaunchReceipt = {
    request,
    kind,
    recipe: recipeIdentity(v),
    pins: b.horizons[p.id],
    target: p.target,
    horizon: p.horizon,
    cloudProject: b.project,
    region: b.region,
    runner: b.runner,
    root: b.root.replace('{model}', p.id),
    run: jobName(b, id),
    parameters: options.parameters ?? v.qualification?.parameters ?? {},
    ...(options.experiment && { experiment: options.experiment }),
  }
  database()
    .prepare("INSERT INTO pipeline_launches VALUES(?,?,'reserved','pending',NULL)")
    .run(id, JSON.stringify(receipt))
  return receipt
}
function jobName(b: StageBinding, id: string): string {
  return `projects/${b.number}/locations/${b.region}/pipelineJobs/${id}`
}
export function reserveLaunch(request: TrainingRequest): LaunchReceipt {
  return atomic(() => resolveLaunch(request))
}

/** Legacy jobs have no launch receipt. Display a version only for an exact saved executable. */
export function historicalRecipe(
  binding: string,
  project: string,
  template: string,
): TemplateVersion | undefined {
  const route = devBinding(binding)
  if (!route) return
  seedCatalog(route)
  const versions = database()
    .prepare(
      "SELECT body FROM pipeline_versions WHERE json_extract(body,'$.binding')=? AND json_extract(body,'$.template')=?",
    )
    .all(binding, template)
    .map((row) => JSON.parse(String(row.body)) as TemplateVersion)
    .filter((v) => v.projects.includes(project))
  if (versions.length === 1) return versions[0]
}
