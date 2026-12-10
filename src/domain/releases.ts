import { supportsScoring } from './pipelines'
import { z } from 'zod'
import type { VertexSource } from './vertex'
import { resourcesFor } from './cloud'
import { advance, artifactSet, matchingJob } from './engine'
import {
  activePolicy,
  byId,
  uid,
  usesErrorScale,
  type Database,
  type Model,
  type Project,
} from './types'

const text = z.string().trim().min(1)
const artifactLocation = text.regex(
  /^gs:\/\/[a-z0-9][a-z0-9._-]*\/[^/\s*?\[\]][^\s*?\[\]]*$/,
  'Supply a saved model object or directory covered by the pinned artifact manifest.',
)
const objectUri = text.regex(
  /^gs:\/\/[a-z0-9][a-z0-9._-]*\/(?:[^\s*?\[\]]*\/)?[^/\s*?\[\]]+$/,
  'Supply the gs:// URI of one saved object.',
)
const reportSchema = z
  .strictObject({
    schema_version: z.literal('1.0'),
    project_id: text,
    pipeline_run_ref: text.describe(
      'Stable training run identity. Use the full resource name for a Vertex pipeline job.',
    ),
    model_version_id: text,
    name: text.optional(),
    artifacts: z.strictObject({
      model_uri: artifactLocation,
      preprocessing_uri: artifactLocation,
      manifest_uri: objectUri,
      manifest_generation: text
        .regex(/^[1-9]\d{0,19}$/, 'Supply the numeric GCS object generation.')
        .describe(
          'Generation of the manifest that pins the model, preprocessing, environment, and schema objects.',
        ),
      input_schema_uri: objectUri,
      output_schema_uri: objectUri,
    }),
    runtime: z.strictObject({ framework: text, environment_uri: objectUri }),
    training_data: z
      .strictObject({
        dataset_version_id: text,
        split_version_id: text,
        target: text,
        prediction_horizon_days: z.number().int().nonnegative(),
      })
      .optional()
      .describe(
        'Original training lineage. Held-out evaluation waits until the registered snapshot and assignment can be verified.',
      ),
    notebook_uri: objectUri.optional(),
    code_version_ref: text.optional(),
  })
  .meta({
    title: 'Model Lifecycle challenger report',
    description:
      'One training-selected model per pipeline run. Model Lifecycle applies the project promotion policy.',
  })
export const challengerJsonSchema = () => z.toJSONSchema(reportSchema, { target: 'draft-2020-12' })
export type ChallengerReport = z.infer<typeof reportSchema>
export type ChallengerExample = 'promotion' | 'reevaluation' | 'missing-lineage' | 'retry'

export function releaseModels(db: Database, projectId: string) {
  const winners = new Set(db.experiments.filter((e) => e.projectId === projectId).map((e) => e.winnerId))
  return db.models.filter((m) => m.projectId === projectId && (m.pipelineVersion || winners.has(m.id)))
}
export function pendingChallengers(db: Database, projectId: string): Model[] {
  const decided = new Set(
    db.decisions.filter((d) => d.projectId === projectId).map((d) => d.challengerId),
  )
  return releaseModels(db, projectId)
    .filter((model) => !model.archived && !decided.has(model.id))
    .sort((a, b) => b.createdAt - a.createdAt)
}
export function promotionStatus(db: Database, p: Project, modelId: string) {
  const decision = db.decisions.find((d) => d.challengerId === modelId)
  if (decision) return decision.outcome
  const policy = activePolicy(db, p)
  const candidate = byId(db.models, modelId)
  if (db.mode !== 'demo') {
    if (!candidate.vertexSource) return 'Awaiting measured evaluation'
    const evaluation = db.evaluations.find((e) => e.id === policy.evaluationId)
    if (
      supportsScoring(candidate.family) &&
      policy.metric === 'roc_auc' &&
      candidate.training?.assignmentId === evaluation?.assignmentId &&
      evaluation?.scoringId === 'scoring-v1' &&
      !matchingJob(db, modelId, policy)?.measurement?.proof
    )
      return 'Ready to evaluate'
  }
  if (p.championId && Boolean(candidate.vertexSource) !== Boolean(byId(db.models, p.championId).vertexSource))
    return 'Awaiting comparable results'
  const waiting = [modelId, p.championId].some((id) => {
    const job = id && matchingJob(db, id, policy)
    return job && (job.state === 'failed' || job.state === 'blocked')
  })
  return waiting ? 'Awaiting comparable results' : 'Evaluating challenger'
}

export function challengerExample(
  db: Database,
  p: Project,
  kind: ChallengerExample = 'promotion',
): ChallengerReport {
  const ev = byId(db.evaluations, activePolicy(db, p).evaluationId)
  const version = p.id + '-' + kind + '-v' + ev.version
  const cloud = resourcesFor(p, 'dev')
  const artifacts = artifactSet(version, 1796404800000 + ev.version)
  const label = p.kind === 'Time series forecasting' ? 'Volume forecast' : p.name
  return {
    schema_version: '1.0',
    project_id: p.id,
    pipeline_run_ref:
      'projects/' +
      (cloud.pipelineProjectId || 'demo-training') +
      '/locations/' + (cloud.region || 'us-central1') + '/pipelineJobs/demo-' +
      version,
    model_version_id: version,
    name:
      label +
      {
        promotion: ' candidate',
        reevaluation: ' recalibration',
        'missing-lineage': ' lineage review',
        retry: ' retry example',
      }[kind],
    artifacts,
    runtime: {
      framework: 'xgboost',
      environment_uri: artifacts.model_uri.replace('model.json', 'environment.json'),
    },
    ...(kind !== 'missing-lineage' && {
      training_data: {
        dataset_version_id: ev.datasetId,
        split_version_id: ev.assignmentId,
        target: p.target,
        prediction_horizon_days: p.horizon,
      },
    }),
    notebook_uri: artifacts.model_uri.replace('model.json', 'training-report.html'),
    code_version_ref: 'demo-training-v5',
  }
}

export function reportForModel(m: Model): ChallengerReport {
  if (!m.pipelineVersion) throw Error('This model has historical experiment evidence.')
  return reportSchema.parse({
    schema_version: '1.0',
    project_id: m.projectId,
    name: m.name,
    model_version_id: m.pipelineVersion,
    pipeline_run_ref: m.provenance.pipeline_run_ref,
    artifacts: m.artifacts,
    runtime: m.runtime,
    notebook_uri: m.provenance.notebook_uri,
    code_version_ref: m.provenance.code_version_ref,
    training_data: m.training && {
      dataset_version_id: m.training.datasetId,
      split_version_id: m.training.assignmentId,
      target: m.target,
      prediction_horizon_days: m.horizon,
    },
  })
}

export function parseChallengerReport(input: unknown): ChallengerReport {
  const parsed = reportSchema.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw Error((issue.path.join('.') || 'Challenger report') + ' — ' + issue.message)
  }
  return parsed.data
}

function simulatedResult(
  report: ChallengerReport,
  p: Project,
  metric: string,
  evaluationVersion: number,
) {
  const demoVersion = (kind: ChallengerExample) =>
    report.model_version_id === p.id + '-' + kind + '-v' + evaluationVersion
  const errorScale = usesErrorScale(metric, p)
  const failOnce = demoVersion('retry')
  if (demoVersion('reevaluation')) return { fixtureScore: errorScale ? 9.8 : 0.818, failOnce }
  if (demoVersion('promotion') || demoVersion('missing-lineage') || failOnce)
    return { fixtureScore: errorScale ? 9.7 : 0.812, failOnce }
  let hash = 0
  for (const char of report.artifacts.manifest_uri + '#' + report.artifacts.manifest_generation)
    hash = (Math.imul(31, hash) + char.charCodeAt(0)) >>> 0
  return { fixtureScore: errorScale ? (940 + (hash % 100)) / 100 : (780 + (hash % 60)) / 1000, failOnce }
}

function sameBundle(model: Model, report: ChallengerReport) {
  return (
    (Object.keys(report.artifacts) as (keyof ChallengerReport['artifacts'])[]).every(
      (key) => model.artifacts[key] === report.artifacts[key],
    ) &&
    model.runtime.framework === report.runtime.framework &&
    model.runtime.environment_uri === report.runtime.environment_uri
  )
}

/** One immutable nomination per model project and pipeline run. The receiver owns evaluation. */
export function submitChallenger(
  db: Database,
  projectId: string,
  input: unknown,
  at = Date.now(),
  source?: VertexSource,
): Model {
  const r = parseChallengerReport(input)
  if (r.project_id !== projectId) throw Error('Choose the model project named in this report.')
  const p = byId(db.projects, projectId),
    policy = activePolicy(db, p)
  const legacyRun = db.experiments.find(
    (e) => e.projectId === projectId && e.pipelineRef === r.pipeline_run_ref,
  )
  if (legacyRun) {
    if (source) throw Error('This Vertex run already has historical experiment evidence in this workspace.')
    const winner = db.models.find((m) => m.id === legacyRun.winnerId)
    if (
      winner &&
      sameBundle(winner, r) &&
      (!r.training_data ||
        (winner.training?.datasetId === r.training_data.dataset_version_id &&
          winner.training.assignmentId === r.training_data.split_version_id &&
          winner.target === r.training_data.target &&
          winner.horizon === r.training_data.prediction_horizon_days))
    )
      return winner
    throw Error(
      'This pipeline run already has historical experiment evidence. Open its recorded challenger or submit a model from a new run.',
    )
  }
  const existing = db.models.find(
    (m) =>
      m.projectId === projectId &&
      m.pipelineVersion &&
      (m.provenance.pipeline_run_ref === r.pipeline_run_ref || m.pipelineVersion === r.model_version_id),
  )
  const training = r.training_data
  if (training) {
    const dataset = db.datasets.find((d) => d.id === training.dataset_version_id)
    const split = db.assignments.find((a) => a.id === training.split_version_id)
    if (
      (dataset && dataset.projectId !== projectId) ||
      (split && (split.projectId !== projectId || split.datasetId !== training.dataset_version_id))
    )
      throw Error('The training dataset and split must belong together in this model project.')
  }
  if (existing) {
    if (source && !existing.vertexSource && db.decisions.some(d => d.challengerId === existing.id))
      throw Error('This run already has a demo decision. Use a clean workspace to receive the live nomination.')
    if (source && existing.vertexSource &&
        (existing.vertexSource.uri !== source.uri || existing.vertexSource.sha256 !== source.sha256 ||
         existing.vertexSource.generation !== source.generation || existing.vertexSource.run !== source.run))
      throw Error('The verified report for this Vertex run has changed. Submit a new pipeline run.')
    const prior = reportForModel(existing)
    if (
      prior.model_version_id !== r.model_version_id ||
      prior.pipeline_run_ref !== r.pipeline_run_ref ||
      !sameBundle(existing, r)
    )
      throw Error(
        'This run or model version already identifies a different submission. Use a new run and version for a different artifact.',
      )
    if (
      training &&
      prior.training_data &&
      JSON.stringify(training) !== JSON.stringify(prior.training_data)
    )
      throw Error('The original training lineage is pinned. Submit a new version to change it.')
    if (
      (r.notebook_uri && prior.notebook_uri && r.notebook_uri !== prior.notebook_uri) ||
      (r.code_version_ref && prior.code_version_ref && r.code_version_ref !== prior.code_version_ref)
    )
      throw Error('Previously reported pipeline provenance is immutable.')
    if (
      db.decisions.some((d) => d.challengerId === existing.id) &&
      ((r.notebook_uri && !prior.notebook_uri) || (r.code_version_ref && !prior.code_version_ref))
    )
      throw Error('The promotion decision has sealed this submission and its handoff.')
  }
  const model: Model = existing ?? {
    id: uid('mdl'),
    projectId,
    pipelineVersion: r.model_version_id,
    name: r.name || r.model_version_id,
    family: r.runtime.framework,
    artifacts: r.artifacts,
    runtime: r.runtime,
    parameters: source?.parameters ?? {},
    provenance: { pipeline_run_ref: r.pipeline_run_ref },
    createdAt: at,
    archived: false,
    nominationOrigin: source ? 'vertex' : db.mode === 'demo' ? 'demo' : 'manual',
    ...(source ? {vertexSource: source} : db.mode !== 'demo' ? {} : {
      fixtureMetric: policy.metric,
      ...simulatedResult(r, p, policy.metric, byId(db.evaluations, policy.evaluationId).version),
    }),
  }
  if (!existing) db.models.push(model)
  if (source && !model.vertexSource) {
    model.nominationOrigin = 'vertex'
    model.vertexSource = source
    delete model.fixtureScore
    delete model.fixtureMetric
    // Discard simulated job evidence for a previously pasted, undecided nomination.
    db.jobs = db.jobs.filter(job => job.modelId !== model.id)
  }
  if (!model.training && training) {
    model.training = { datasetId: training.dataset_version_id, assignmentId: training.split_version_id }
    model.target = training.target
    model.horizon = training.prediction_horizon_days
  }
  model.provenance.notebook_uri ??= r.notebook_uri
  model.provenance.code_version_ref ??= r.code_version_ref
  advance(db, at)
  return model
}
