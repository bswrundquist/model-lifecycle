import { z } from 'zod'
import { inspectArtifactManifest } from './artifacts'
import { BUCKET, activePolicy, byId, sameContext, uid, usesErrorScale, trialsOf } from './types'
import type { Context, Database, Experiment, Model, Project, TrainingLineage } from './types'
import { advance } from './engine'
import { gcsLocation } from './data'
import { sampleParameters, saveSpace, validateParameters } from './spaces'

const value = z.union([z.string(), z.number().finite(), z.boolean()])
const ctx = z.object({
  dataset_version_id: z.string(),
  split_version_id: z.string(),
  scoring_version_id: z.string(),
})
const trainingContext = ctx.extend({
  target: z.string(),
  prediction_horizon_days: z.number().int().nonnegative(),
})
const timestamp = z.string().datetime({ offset: true })
const uri = z.string().refine(gcsLocation, 'Use a gs:// object location.')
const artifacts = z.object({
  model_uri: uri,
  preprocessing_uri: uri.optional(),
  manifest_uri: uri.optional(),
  manifest_generation: z
    .string()
    .regex(/^[1-9][0-9]{0,19}$/, 'Supply a positive numeric GCS generation.')
    .optional(),
  input_schema_uri: uri.optional(),
  output_schema_uri: uri.optional(),
})
const schema = z.object({
  project_id: z.string(),
  external_experiment_id: z.string().min(1),
  name: z.string().min(1),
  finalized: z.boolean(),
  model_family: z.string().min(1),
  pipeline_run_ref: z.string().optional(),
  notebook_uri: uri.optional(),
  code_version_ref: z.string().optional(),
  validation_context: ctx.optional(),
  search_space_id: z.string().optional(),
  search_space: z.object({ name: z.string().min(1), parameters: z.array(z.unknown()) }).optional(),
  training: trainingContext.optional(),
  created_at: timestamp.optional(),
  finished_at: timestamp.optional(),
  demo_worker_interruption: z.boolean().optional(),
  trials: z
    .array(
      z.object({
        external_trial_id: z.string().min(1),
        number: z.number().int().positive(),
        state: z.enum(['queued', 'running', 'completed', 'failed', 'pruned', 'cancelled']),
        training: trainingContext.optional(),
        started_at: timestamp.optional(),
        finished_at: timestamp.optional(),
        parameters: z.record(z.string(), value).optional(),
        duration_seconds: z.number().nonnegative().optional(),
        metrics: z
          .array(
            z.object({
              metric: z.string().min(1),
              value: z.number().finite(),
              partition: z.enum(['Training', 'Validation', 'Held-out Evaluation']),
              context: ctx.optional(),
              evaluation_version_id: z.string().optional(),
            }),
          )
          .optional(),
        artifacts: artifacts.optional(),
        environment_uri: uri.optional(),
        log: z.string().optional(),
      }),
    )
    .min(1, 'Include at least one trial.'),
})
const toContext = (v?: z.infer<typeof ctx>): Context => ({
  datasetId: v?.dataset_version_id || '',
  assignmentId: v?.split_version_id || '',
  scoringId: v?.scoring_version_id || '',
})
export type Sample =
  | 'Finalized result'
  | 'Running report'
  | 'Missing provenance'
  | 'Worker retry'
  | 'Mismatched validation'
export function externalSample(
  db: Database,
  p: Project,
  mode: Sample = 'Finalized result',
  key?: string,
) {
  const pol = activePolicy(db, p),
    ev = byId(db.evaluations, pol.evaluationId)
  const run =
    key ??
    'optuna-' +
      p.id +
      '-' +
      (mode === 'Running report' || mode === 'Finalized result'
        ? 'external'
        : mode.toLowerCase().replaceAll(' ', '-')) +
      '-v' +
      ev.version
  const context = {
    dataset_version_id: ev.datasetId,
    split_version_id: ev.assignmentId,
    scoring_version_id: 'validation-v1',
  }
  const complete = mode !== 'Running report',
    space = db.spaces.find((s) => s.projectId === p.id && !s.archived)
  return {
    project_id: p.id,
    external_experiment_id: run,
    name: 'External regularization study',
    finalized: complete,
    model_family: 'XGBoost',
    pipeline_run_ref: 'vertex-demo/external/' + run,
    notebook_uri: BUCKET + '/reports/' + run + '.html',
    code_version_ref: 'demo-training-v5',
    validation_context: context,
    search_space_id: space?.id,
    training:
      mode === 'Missing provenance'
        ? undefined
        : { ...context, target: p.target, prediction_horizon_days: p.horizon },
    demo_worker_interruption: mode === 'Worker retry' || undefined,
    trials: [1, 2, 3].map((n) => {
      const base = BUCKET + '/external/' + run + '/trial-' + n + '/'
      return {
        external_trial_id: 'external-trial-' + n,
        number: n,
        state: complete ? 'completed' : 'running',
        parameters: space
          ? sampleParameters(space.parameters, n)
          : { learning_rate: 0.01 * n, max_depth: 3 + n },
        duration_seconds: complete ? 112 + n * 19 : 0,
        metrics: complete
          ? [
              {
                metric: pol.metric,
                value: !usesErrorScale(pol.metric, p) ? +(0.81 + 0.003 * n).toFixed(3) : 10 - n / 10,
                partition: 'Validation',
                context:
                  mode === 'Mismatched validation'
                    ? { ...context, scoring_version_id: 'other-scorer' }
                    : context,
              },
            ]
          : [],
        artifacts: complete
          ? {
              model_uri: base + 'model.json',
              manifest_uri: base + 'manifest.json',
              manifest_generation: '179640480000000' + n,
              preprocessing_uri: base + 'preprocess.pkl',
              input_schema_uri: base + 'inputs.json',
              output_schema_uri: base + 'outputs.json',
            }
          : undefined,
        environment_uri: complete ? base + 'environment.json' : undefined,
      }
    }),
  }
}
export function ingest(db: Database, projectId: string, input: unknown, at = Date.now()): Experiment {
  const parsed = schema.safeParse(input)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw Error(issue.path.join('.') + ' — ' + issue.message)
  }
  const r = parsed.data,
    p = byId(db.projects, projectId),
    policy = activePolicy(db, p)
  if (r.project_id !== p.id) throw Error('Payload project_id must match the selected project.')
  if (
    r.pipeline_run_ref &&
    db.models.some(
      (m) =>
        m.projectId === projectId &&
        m.pipelineVersion &&
        m.provenance.pipeline_run_ref === r.pipeline_run_ref,
    )
  )
    throw Error(
      'This pipeline run already submitted a selected model. Open its promotion review in Challengers.',
    )
  if (
    new Set(r.trials.map((t) => t.external_trial_id)).size !== r.trials.length ||
    new Set(r.trials.map((t) => t.number)).size !== r.trials.length
  )
    throw Error('Each trial needs a unique external_trial_id and trial number.')
  if (r.finalized && r.trials.some((t) => t.state === 'running' || t.state === 'queued'))
    throw Error('A finalized report must contain terminal trial states.')
  let e = db.experiments.find((e) => e.projectId === p.id && e.externalId === r.external_experiment_id)
  if (!e) {
    const space = r.search_space
      ? saveSpace(
          db,
          p.id,
          r.search_space.name,
          r.search_space.parameters,
          undefined,
          'Reported externally',
        )
      : db.spaces.find((s) => s.id === r.search_space_id && s.projectId === p.id)
    e = {
      id: uid('exp'),
      projectId: p.id,
      name: r.name,
      description: 'Results received from a simulated external training pipeline.',
      source: 'Reported externally',
      state: 'running',
      family: r.model_family,
      template: 'external-pipeline',
      context: toContext(r.validation_context),
      searchSpaceId: space?.id || '',
      policyId: policy.id,
      budget: 0,
      pipelineArgs: {},
      pipelineRef: r.pipeline_run_ref || '',
      externalId: r.external_experiment_id,
      createdAt: at,
      finalized: false,
      archived: false,
      nextAt: 0,
      cadence: 0,
      fixtureScore: usesErrorScale(policy.metric, p) ? 9.75 : 0.818,
    }
    if (r.created_at) e.createdAt = Date.parse(r.created_at)
    db.experiments.push(e)
  } else {
    if (r.pipeline_run_ref && e.pipelineRef && r.pipeline_run_ref !== e.pipelineRef)
      throw Error('An external experiment cannot switch pipeline identities.')
    e.pipelineRef ||= r.pipeline_run_ref || ''
    if (r.search_space_id && !e.searchSpaceId)
      e.searchSpaceId =
        db.spaces.find((space) => space.id === r.search_space_id && space.projectId === p.id)?.id || ''
    if (r.search_space_id && e.searchSpaceId && e.searchSpaceId !== r.search_space_id && !r.search_space)
      throw Error('The registered search-space version is frozen.')
    if (r.model_family !== e.family)
      throw Error('The model family is frozen for this external experiment.')
    if (
      r.validation_context &&
      e.context.datasetId &&
      !sameContext(e.context, toContext(r.validation_context))
    )
      throw Error(
        'The validation context is frozen. Report a new external experiment for a different snapshot.',
      )
    if (!e.context.datasetId && r.validation_context) e.context = toContext(r.validation_context)
    if (r.search_space) {
      const params = validateParameters(r.search_space.parameters)
      if (!e.searchSpaceId)
        e.searchSpaceId = saveSpace(
          db,
          p.id,
          r.search_space.name,
          params,
          undefined,
          'Reported externally',
        ).id
      else if (JSON.stringify(byId(db.spaces, e.searchSpaceId).parameters) !== JSON.stringify(params))
        throw Error('The search-space snapshot is frozen.')
    }
    if (e.finalized && !r.finalized) return e
  }
  for (const row of r.trials) {
    let t = db.trials.find((t) => t.experimentId === e.id && t.externalId === row.external_trial_id)
    if (!t) {
      if (e.winnerId) throw Error('The winner is recorded. Send additional trials in a new experiment.')
      if (db.trials.some((t) => t.experimentId === e.id && t.number === row.number))
        throw Error('A different external trial already uses number ' + row.number + '.')
      t = {
        id: uid('trial'),
        externalId: row.external_trial_id,
        experimentId: e.id,
        number: row.number,
        state: row.state,
        metrics: [],
        params: row.parameters || {},
        duration: 0,
        startedAt: at - (row.duration_seconds || 0) * 1000,
        log: '',
      }
      db.trials.push(t)
    }
    if (row.number !== t.number || (e.finalized && t.state !== row.state))
      throw Error('A finalized trial identity or terminal state cannot change.')
    if (
      row.parameters &&
      Object.keys(t.params).length &&
      (Object.keys(t.params).length !== Object.keys(row.parameters).length ||
        Object.entries(row.parameters).some(([k, v]) => t!.params[k] !== v))
    )
      throw Error('Reported trial parameters conflict with the stored configuration.')
    t.state = row.state
    t.params = row.parameters || t.params
    t.duration = row.duration_seconds ?? t.duration
    t.log =
      row.log ??
      (row.state === 'completed'
        ? 'Finalized metrics received from the external pipeline.'
        : 'External pipeline reported ' + row.state + '.')
    if (row.started_at) t.startedAt = Date.parse(row.started_at)
    if (row.finished_at) t.finishedAt = Date.parse(row.finished_at)
    if (r.finalized) t.finishedAt ??= at
    if (t.startedAt !== undefined && t.finishedAt !== undefined && t.finishedAt < t.startedAt)
      throw Error('Trial finish time must follow its start time.')
    for (const metric of row.metrics || []) {
      const context = toContext(metric.context),
        existing = t.metrics.find(
          (m) =>
            m.metric === metric.metric &&
            m.partition === metric.partition &&
            sameContext(m.context, context) &&
            m.evaluationId === metric.evaluation_version_id,
        )
      if (existing && existing.value !== metric.value && e.finalized)
        throw Error('Finalized metric values are immutable. Use a new external experiment ID.')
      if (existing) existing.value = metric.value
      else
        t.metrics.push({
          metric: metric.metric,
          partition: metric.partition,
          value: metric.value,
          context,
          evaluationId: metric.evaluation_version_id,
        })
    }
    if (row.artifacts) {
      let m = t.modelId ? byId(db.models, t.modelId) : undefined
      if (!m) {
        m = {
          id: uid('mdl'),
          projectId: p.id,
          experimentId: e.id,
          trialId: t.id,
          name: e.family + ' · external T' + String(t.number).padStart(2, '0'),
          family: e.family,
          artifacts: { model_uri: row.artifacts.model_uri },
          runtime: { framework: e.family.toLowerCase() },
          parameters: { ...t.params },
          provenance: {},
          createdAt: at,
          archived: false,
          fixtureMetric: byId(db.policies, e.policyId).metric,
          fixtureScore: e.fixtureScore,
          failOnce: r.demo_worker_interruption,
        }
        db.models.push(m)
        t.modelId = m.id
      }
      for (const [key, val] of Object.entries(row.artifacts))
        if (
          m.artifacts[key as keyof Model['artifacts']] &&
          m.artifacts[key as keyof Model['artifacts']] !== val
        )
          throw Error('A registered model artifact cannot be replaced. Use a new trial ID.')
      Object.assign(m.artifacts, row.artifacts)
    }
    if (t.modelId) {
      const m = byId(db.models, t.modelId)
      m.parameters = { ...t.params }
      const reportedTraining = row.training ?? r.training
      if (reportedTraining) {
        const training = toContext(reportedTraining)
        if (
          m.training &&
          (!sameContext(m.training, training) ||
            m.target !== reportedTraining.target ||
            m.horizon !== reportedTraining.prediction_horizon_days)
        )
          throw Error('Training lineage is immutable once supplied.')
        m.training = training
        m.target = reportedTraining.target
        m.horizon = reportedTraining.prediction_horizon_days
      }
      if (
        m.runtime.environment_uri &&
        row.environment_uri &&
        m.runtime.environment_uri !== row.environment_uri
      )
        throw Error('The saved runtime is immutable.')
      m.runtime.environment_uri ??= row.environment_uri
      m.provenance.pipeline_run_ref ??= r.pipeline_run_ref
      m.provenance.notebook_uri ??= r.notebook_uri
      m.provenance.code_version_ref ??= r.code_version_ref
      if (db.mode === 'demo') inspectArtifactManifest(m)
    }
  }
  const all = db.trials.filter((t) => t.experimentId === e.id)
  if (r.finalized && all.some((t) => ['running', 'queued'].includes(t.state)))
    throw Error('Report terminal states for all previously received trials before finalization.')
  e.budget = all.length
  e.finalized = r.finalized
  e.state = r.finalized ? 'completed' : 'running'
  if (r.finalized) e.finishedAt ??= r.finished_at ? Date.parse(r.finished_at) : at
  if (e.finishedAt !== undefined && e.finishedAt < e.createdAt)
    throw Error('Experiment finish time must follow its creation time.')
  advance(db, at)
  return e
}

/** Reopen a report against its original run and validation context, including after a policy change. */
export function editableReport(
  db: Database,
  p: Project,
  mode: Sample,
  key?: string,
): z.input<typeof schema> {
  const sample = externalSample(db, p, mode, key)
  const run = key && db.experiments.find((e) => e.projectId === p.id && e.externalId === key)
  if (!run) return schema.parse(sample)
  const frozenPolicy = byId(db.policies, run.policyId)
  const encode = (c: TrainingLineage) => ({
    dataset_version_id: c.datasetId,
    split_version_id: c.assignmentId,
    scoring_version_id: c.scoringId ?? '',
  })
  const context = encode(run.context)
  const knownModel = db.models.find((m) => m.experimentId === run.id && m.training)
  const demoFixture = run.pipelineRef === 'vertex-demo/external/' + run.externalId
  const training = knownModel?.training
    ? {
        ...encode(knownModel.training),
        target: knownModel.target!,
        prediction_horizon_days: knownModel.horizon!,
      }
    : demoFixture
      ? { ...context, target: p.target, prediction_horizon_days: p.horizon }
      : undefined
  return {
    ...sample,
    project_id: run.projectId,
    name: run.name,
    model_family: run.family,
    external_experiment_id: run.externalId!,
    validation_context: context,
    training,
    search_space_id: run.searchSpaceId || undefined,
    pipeline_run_ref: run.pipelineRef || undefined,
    notebook_uri: knownModel?.provenance.notebook_uri ?? (demoFixture ? sample.notebook_uri : undefined),
    code_version_ref:
      knownModel?.provenance.code_version_ref ?? (demoFixture ? sample.code_version_ref : undefined),
    finalized: run.finalized || mode !== 'Running report',
    trials: trialsOf(db, run.id).map((t) => {
      const m = t.modelId ? byId(db.models, t.modelId) : undefined
      const fixture =
        demoFixture && mode !== 'Running report'
          ? sample.trials.find((row) => row.number === t.number)
          : undefined
      const completeFixture = fixture && !run.finalized
      return {
        external_trial_id: t.externalId!,
        number: t.number,
        state: completeFixture ? 'completed' : t.state,
        parameters: t.params,
        duration_seconds: t.duration || fixture?.duration_seconds,
        training: m?.training
          ? { ...encode(m.training), target: m.target!, prediction_horizon_days: m.horizon! }
          : undefined,
        started_at: t.startedAt === undefined ? undefined : new Date(t.startedAt).toISOString(),
        finished_at: t.finishedAt === undefined ? undefined : new Date(t.finishedAt).toISOString(),
        artifacts: m?.artifacts ?? (completeFixture ? fixture.artifacts : undefined),
        environment_uri:
          m?.runtime.environment_uri ?? (completeFixture ? fixture.environment_uri : undefined),
        metrics:
          t.metrics.length || !completeFixture
            ? t.metrics.map((v) => ({
                ...v,
                context: encode(v.context),
                evaluation_version_id: v.evaluationId,
              }))
            : [
                {
                  metric: frozenPolicy.metric,
                  value: usesErrorScale(frozenPolicy.metric, p)
                    ? 10 - t.number / 10
                    : +(0.81 + 0.003 * t.number).toFixed(3),
                  partition: 'Validation',
                  context,
                },
              ],
        log: t.log,
      }
    }),
  }
}
