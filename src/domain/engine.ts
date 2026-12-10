import { approvedFor } from './equivalence'
import type { HeldOutResult } from './vertex'
import { comparable, decisionKind, side, validProof } from './evidence'
import Decimal from 'decimal.js'
import { inspectArtifactManifest } from './artifacts'
import {
  BUCKET,
  byId,
  activePolicy,
  sameContext,
  selectedBy,
  scoreText,
  trialsOf,
  uid,
  usesErrorScale,
} from './types'
import type {
  Artifacts,
  Database,
  Decision,
  EvaluationJob,
  Experiment,
  Model,
  Policy,
  Project,
  Trial,
  Values,
} from './types'
import { compatibility } from './data'
import { sampleParameters } from './spaces'

export type PolicyInput = Pick<
  Policy,
  'metric' | 'label' | 'direction' | 'mode' | 'threshold' | 'evaluationId'
>
export function setPolicy(db: Database, p: Project, input: PolicyInput) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(input.metric) || !input.label.trim())
    throw Error('Supply a metric identifier and a readable label.')
  if (!Number.isFinite(input.threshold) || input.threshold < 0)
    throw Error('Minimum improvement must be zero or greater.')
  if (
    input.evaluationId
      ? byId(db.evaluations, input.evaluationId).projectId !== p.id
      : db.evaluations.some((e) => e.projectId === p.id)
  )
    throw Error('Select an evaluation from this project.')
  const old = db.policies.find((v) => v.id === p.policyId)
  if (old && (Object.keys(input) as (keyof PolicyInput)[]).every((k) => old[k] === input[k])) return old
  const policy: Policy = {
    ...input,
    id: uid('policy'),
    projectId: p.id,
    version: (old?.version ?? 0) + 1,
    createdAt: Date.now(),
  }
  db.policies.push(policy)
  p.policyId = policy.id
  return policy
}
export const validationMetric = (db: Database, e: Experiment, t: Trial) => {
  const policy = byId(db.policies, e.policyId)
  return t.metrics.find(
    (m) =>
      m.partition === 'Validation' && m.metric === policy.metric && sameContext(m.context, e.context),
  )
}
export function eligibility(db: Database, e: Experiment, t: Trial) {
  if (t.state !== 'completed') return 'Trial is ' + t.state + '.'
  if (!t.modelId || !db.models.some((m) => m.id === t.modelId && m.artifacts.model_uri))
    return 'Model artifact has not been reported.'
  const assignment = db.assignments.find((a) => a.id === e.context.assignmentId)
  if (
    !assignment ||
    assignment.datasetId !== e.context.datasetId ||
    assignment.projectId !== e.projectId ||
    !e.context.scoringId
  )
    return 'Validation provenance is incomplete or unregistered.'
  if (!Number.isFinite(validationMetric(db, e, t)?.value))
    return 'Missing finite validation metric or mismatched dataset, split, or scoring context.'
  if (e.rankedTrialIds && !e.rankedTrialIds.includes(t.id))
    return 'Metadata arrived after winner selection. The original validation ranking is frozen.'
  return ''
}
export function eligibleTrials(db: Database, e: Experiment) {
  const direction = byId(db.policies, e.policyId).direction
  return trialsOf(db, e.id)
    .filter((t) => !eligibility(db, e, t))
    .sort((a, b) => {
      const diff = validationMetric(db, e, a)!.value - validationMetric(db, e, b)!.value
      return (direction === 'maximize' ? -diff : diff) || a.number - b.number
    })
}
export function applyThreshold(
  challenger: number,
  incumbent: number | null,
  policy: Pick<Policy, 'direction' | 'threshold' | 'mode'>,
) {
  if (!Number.isFinite(challenger) || (incumbent !== null && !Number.isFinite(incumbent)))
    throw Error('A finite held-out score is required.')
  if (incumbent === null) return { promote: true, improvement: null, percentage: null }
  const delta =
    policy.direction === 'maximize'
      ? new Decimal(challenger).minus(incumbent)
      : new Decimal(incumbent).minus(challenger)
  const percent = incumbent === 0 ? null : delta.times(100).dividedBy(new Decimal(incumbent).abs())
  const measured = policy.mode === 'absolute' ? delta : percent
  return {
    promote: delta.gt(0) && measured !== null && measured.gte(policy.threshold),
    improvement: delta.toNumber(),
    percentage: percent?.toNumber() ?? null,
  }
}
export interface LaunchInput {
  name: string
  description: string
  datasetId: string
  assignmentId: string
  searchSpaceId: string
  family: string
  template: string
  budget: number
  timeout?: number
  pipelineArgs: Values
  sourceId?: string
}
export function launch(db: Database, p: Project, input: LaunchInput, at = Date.now()): Experiment {
  if (!input.name.trim()) throw Error('Enter an experiment name.')
  if (!Number.isInteger(input.budget) || input.budget < 1 || input.budget > 100)
    throw Error('Choose a trial budget between 1 and 100.')
  if (input.timeout !== undefined && (!Number.isFinite(input.timeout) || input.timeout <= 0))
    throw Error('Timeout must be greater than zero minutes.')
  if (!input.searchSpaceId)
    throw Error('Create a search space for this experiment or submit a pipeline-selected challenger.')
  const a = byId(db.assignments, input.assignmentId),
    space = byId(db.spaces, input.searchSpaceId)
  if (
    a.projectId !== p.id ||
    a.datasetId !== input.datasetId ||
    space.projectId !== p.id ||
    space.archived
  )
    throw Error('Choose a matching dataset, saved split, and active search space.')
  const dataset = byId(db.datasets, input.datasetId),
    config = byId(db.definitions, a.definitionId).config
  if (dataset.target !== p.target)
    throw Error('This snapshot targets ' + dataset.target + '. Choose a dataset for ' + p.target + '.')
  if (config.strategy === 'time' && config.horizon !== p.horizon)
    throw Error('Use a chronological split with the project prediction horizon.')
  const id = uid('exp'),
    policy = activePolicy(db, p)
  const e: Experiment = {
    id,
    projectId: p.id,
    name: input.name.trim(),
    description: input.description.trim(),
    family: input.family,
    source: 'Launched here',
    state: 'queued',
    template: input.template,
    context: { datasetId: a.datasetId, assignmentId: a.id, scoringId: 'validation-v1' },
    searchSpaceId: space.id,
    policyId: policy.id,
    budget: input.budget,
    timeout: input.timeout,
    pipelineArgs: input.pipelineArgs,
    pipelineRef: 'vertex-demo/' + id,
    createdAt: at,
    finalized: false,
    archived: false,
    sourceId: input.sourceId,
    nextAt: at + 1300,
    cadence: 1400,
    fixtureScore: usesErrorScale(policy.metric, p) ? 9.7 : 0.812,
  }
  db.experiments.push(e)
  for (let n = 1; n <= e.budget; n++)
    db.trials.push({
      id: id + '-t' + n,
      experimentId: id,
      number: n,
      params: sampleParameters(space.parameters, n),
      state: 'queued',
      metrics: [],
      duration: 0,
      log: 'Waiting for a simulated Vertex worker.',
    })
  return e
}
export function artifactSet(id: string, at = Date.now()): Required<Artifacts> {
  const base = BUCKET + '/models/' + id + '/'
  return {
    model_uri: base + 'model.json',
    preprocessing_uri: base + 'preprocessor.pkl',
    manifest_uri: base + 'artifacts.json',
    manifest_generation: String(at * 1000),
    input_schema_uri: base + 'input-schema.json',
    output_schema_uri: base + 'output-schema.json',
  }
}
export function finishTrial(
  db: Database,
  e: Experiment,
  t: Trial,
  at: number,
  override?: { score: number; base: number; name?: string },
) {
  t.finishedAt = at
  t.startedAt ??= e.createdAt
  t.duration = Math.max(1, Math.round((at - t.startedAt) / 1000))
  if (!override && e.budget >= 8 && (t.number === 3 || t.number === 5)) {
    t.state = t.number === 3 ? 'pruned' : 'failed'
    t.log =
      t.state === 'pruned'
        ? 'Early stopping triggered in the simulated validation callback.'
        : 'Worker exited before artifact registration.'
    return
  }
  const policy = byId(db.policies, e.policyId),
    p = byId(db.projects, e.projectId)
  const unitScale = !usesErrorScale(policy.metric, p)
  const score =
    override?.score ??
    (unitScale
      ? +(0.792 + ((t.number * 17) % 53) / 1000).toFixed(3)
      : +(10.4 - ((t.number * 17) % 53) / 50).toFixed(2))
  t.state = 'completed'
  t.log = 'Validation metrics logged. Versioned model and preprocessor registered.'
  t.metrics = [
    { metric: policy.metric, value: score, partition: 'Validation', context: { ...e.context } },
    {
      metric: unitScale
        ? policy.metric === 'log_loss'
          ? 'brier_score'
          : 'log_loss'
        : policy.metric === 'mae'
          ? 'rmse'
          : 'mae',
      value: unitScale ? +(0.91 - score * 0.62).toFixed(4) : +(score * 0.73).toFixed(3),
      partition: 'Validation',
      context: { ...e.context },
    },
  ]
  const id = uid('mdl'),
    artifacts = artifactSet(id, at)
  const model: Model = {
    id,
    projectId: p.id,
    experimentId: e.id,
    trialId: t.id,
    family: e.family,
    name: override?.name || e.family + ' · ' + e.name + ' / T' + String(t.number).padStart(2, '0'),
    artifacts,
    runtime: {
      framework: e.family.toLowerCase(),
      environment_uri: BUCKET + '/models/' + id + '/environment.json',
    },
    training: { ...e.context },
    target: p.target,
    horizon: p.horizon,
    parameters: { ...t.params },
    createdAt: at,
    archived: false,
    fixtureMetric: policy.metric,
    fixtureScore: override?.base ?? e.fixtureScore,
    provenance: {
      pipeline_run_ref: e.pipelineRef,
      notebook_uri: BUCKET + '/reports/' + e.id + '.html',
      code_version_ref: 'demo-training-v4',
    },
  }
  if (db.mode === 'demo') inspectArtifactManifest(model)
  db.models.push(model)
  t.modelId = id
}
export function cancelExperiment(db: Database, e: Experiment, at = Date.now()) {
  if (e.state !== 'running' && e.state !== 'queued')
    throw Error('Only a queued or running experiment can be cancelled.')
  for (const t of trialsOf(db, e.id))
    if (t.state === 'running' || t.state === 'queued') {
      t.state = 'cancelled'
      t.finishedAt = at
      t.duration = t.startedAt ? Math.max(0, (at - t.startedAt) / 1000) : 0
      t.log = 'Cancelled before completion.'
    }
  e.state = 'cancelled'
  e.finishedAt = at
  e.finalized = true
}
export const matchingJob = (db: Database, modelId: string, p: Policy) =>
  db.jobs.find(
    (j) => j.modelId === modelId && j.evaluationId === p.evaluationId && j.metric === p.metric,
  )
function evaluationIssue(db: Database, id: string, evaluationId: string) {
  const issue = compatibility(db, id, evaluationId)
  if (issue) return issue
  const model = byId(db.models, id)
  return db.mode !== 'demo' || model.vertexSource || model.fixtureScore === undefined
    ? 'A measured held-out evaluation is required.'
    : ''
}
function ensureJob(db: Database, modelId: string, policy: Policy, at: number) {
  const existing = matchingJob(db, modelId, policy)
  if (existing) return existing
  const evaluation = byId(db.evaluations, policy.evaluationId)
  const original = db.jobs.find(
    (j) =>
      j.modelId === modelId &&
      j.metric === policy.metric &&
      j.measurement?.proof &&
      j.measurement.scoringId === evaluation.scoringId &&
      approvedFor(j.measurement, evaluation.datasetId, evaluation.assignmentId),
  )
  const issue = evaluationIssue(db, modelId, policy.evaluationId)
  const j: EvaluationJob = {
    id: uid('job'),
    projectId: policy.projectId,
    modelId,
    evaluationId: policy.evaluationId,
    metric: policy.metric,
    state: issue ? 'blocked' : 'running',
    reason: issue || 'Scoring the saved model and preprocessor on the held-out membership.',
    dueAt: at + 3600,
    attempts: 1,
  }
  if (original)
    Object.assign(j, {
      state: 'completed',
      score: original.score,
      measurement: structuredClone(original.measurement),
      finishedAt: original.finishedAt,
      evidenceKind: 'measured',
      reason: 'Verified measurement on the approved evaluation population.',
    })
  db.jobs.push(j)
  return j
}
export function retryJob(db: Database, id: string, at = Date.now()) {
  const j = byId(db.jobs, id)
  if (j.state !== 'failed' && j.state !== 'blocked')
    throw Error('This evaluation does not need a retry.')
  const issue = evaluationIssue(db, j.modelId, j.evaluationId)
  if (issue) throw Error(issue)
  j.attempts++
  j.state = 'running'
  j.reason = 'Retrying the saved model on the same evaluation version.'
  j.dueAt = at + 2400
}
export function recordHeldOutResult(
  db: Database,
  jobId: string,
  result: HeldOutResult,
  at = Date.now(),
) {
  const job = byId(db.jobs, jobId)
  const model = byId(db.models, job.modelId)
  const evaluation = byId(db.evaluations, job.evaluationId)
  const assignment = byId(db.assignments, evaluation.assignmentId)
  const policy = activePolicy(db, byId(db.projects, job.projectId))
  if (
    !validProof(model, result) ||
    model.pipelineVersion !== result.modelVersion ||
    model.training?.assignmentId !== result.splitId ||
    model.training.datasetId !== result.datasetId ||
    policy.evaluationId !== job.evaluationId ||
    policy.metric !== job.metric ||
    (!result.proof?.evaluatorRun && result.metric !== 'roc_auc') ||
    job.metric !== result.metric ||
    (!result.proof?.evaluatorRun && result.scoringId !== 'scoring-v1') ||
    evaluation.scoringId !== result.scoringId ||
    !approvedFor(result, evaluation.datasetId, assignment.id) ||
    !Number.isInteger(result.rows) ||
    result.rows <= 0 ||
    assignment.publishedAudit?.counts.held_out_evaluation.rows !== result.rows ||
    !Number.isFinite(result.score) ||
    (result.metric === 'roc_auc' && (result.score < 0 || result.score > 1)) ||
    (evaluation.datasetId === result.datasetId && compatibility(db, model.id, evaluation.id))
  )
    throw Error('The measurement must match the model and the active registered holdout.')
  if (job.state === 'completed' && job.measurement?.proof) {
    if (JSON.stringify(job.measurement) !== JSON.stringify(result))
      throw Error('This evaluation already has a different score or evidence receipt.')
    return
  }
  const proof = result.proof!
  model.artifactManifest = {
    uri: proof.artifact.uri,
    generation: proof.artifact.generation,
    objects: Object.entries(proof.objects).map(([role, pin]) => ({ role, ...pin })),
  }
  Object.assign(job, {
    state: 'completed',
    evidenceKind: 'measured',
    score: result.score,
    measurement: result,
    finishedAt: at,
    reason:
      'Measured ' + policy.label + ' on ' + result.rows.toLocaleString() + ' held-out observations.',
  })
  advance(db, at)
}
function commitComparison(db: Database, model: Model, at: number) {
  const p = byId(db.projects, model.projectId),
    policy = activePolicy(db, p),
    challenger = ensureJob(db, model.id, policy, at)
  const incumbent = p.championId ? ensureJob(db, p.championId, policy, at) : null
  if (challenger.state !== 'completed' || (incumbent && incumbent.state !== 'completed')) return
  // A measured release decision requires measured evidence for every participating model.
  if (incumbent && Boolean(challenger.measurement) !== Boolean(incumbent.measurement)) return
  if (db.mode !== 'demo' || challenger.measurement) {
    if (
      !challenger.measurement ||
      !validProof(model, challenger.measurement) ||
      (incumbent &&
        (!incumbent.measurement ||
          !validProof(byId(db.models, incumbent.modelId), incumbent.measurement) ||
          !comparable(challenger.measurement, incumbent.measurement)))
    )
      return
  } else if (
    challenger.evidenceKind !== 'simulated' ||
    (incumbent && incumbent.evidenceKind !== 'simulated')
  )
    return
  const previous = incumbent?.score ?? null,
    value = challenger.score!,
    calc = applyThreshold(value, previous, policy)
  const unit = policy.mode === 'percentage' ? '%' : ' absolute',
    digits = policy.metric === 'rmse' ? 1 : 3
  const threshold = scoreText(policy.threshold, policy.mode === 'percentage' ? 1 : digits) + unit
  const result = calc.promote ? 'Champion updated' : 'Champion retained'
  let reason: string
  if (previous === null)
    reason =
      'First champion selected with a held-out ' + policy.label + ' of ' + scoreText(value, digits) + '.'
  else if (policy.mode === 'percentage' && calc.percentage === null)
    reason =
      'The incumbent score is zero. Relative improvement is undefined. Select an absolute threshold for a subsequent comparison.'
  else if (calc.improvement === 0)
    reason =
      'Both models scored ' +
      scoreText(value, digits) +
      '. A strictly better held-out score is required.'
  else {
    const improvement =
      policy.mode === 'percentage'
        ? scoreText(calc.percentage!, 2) + '%'
        : scoreText(calc.improvement!, digits)
    reason =
      policy.label +
      ' moved from ' +
      scoreText(previous, digits) +
      ' to ' +
      scoreText(value, digits) +
      '. The improvement of ' +
      improvement +
      (calc.promote ? ' meets ' : ' falls below ') +
      'the required ' +
      threshold +
      '.'
  }
  const d: Decision = {
    id: uid('decision'),
    target: p.target,
    horizon: p.horizon,
    evidence: {
      challenger: side(challenger, model),
      incumbent: incumbent ? side(incumbent, byId(db.models, incumbent.modelId)) : null,
    },
    projectId: p.id,
    ...(model.experimentId && { experimentId: model.experimentId }),
    revision: p.revision + Number(calc.promote),
    challengerId: model.id,
    previousChampionId: p.championId,
    championId: calc.promote ? model.id : p.championId!,
    challengerScore: value,
    previousScore: previous,
    score: calc.promote ? value : previous!,
    evaluationId: policy.evaluationId,
    policy: { ...policy },
    improvement: calc.improvement,
    percentage: calc.percentage,
    outcome: result,
    reason,
    at,
  }
  db.decisions.push(d)
  if (calc.promote) {
    p.revision++
    p.championId = d.championId
    byId(db.models, d.championId).archived = false
  }
}
export function advance(db: Database, at = Date.now()): boolean {
  let changed = false
  for (const e of db.experiments) {
    if (db.mode !== 'demo' || e.source !== 'Launched here' || e.finalized || e.nextAt > at) continue
    changed = true
    if (e.timeout && at - e.createdAt >= e.timeout * 60000) {
      cancelExperiment(db, e, at)
      continue
    }
    const trials = trialsOf(db, e.id)
    for (const t of trials.filter((t) => t.state === 'running')) finishTrial(db, e, t, at)
    const queued = trials
      .filter((t) => t.state === 'queued')
      .slice(0, Math.max(1, Math.ceil(e.budget / 5)))
    queued.forEach((t) => {
      t.state = 'running'
      t.startedAt = at
      t.log = 'Simulated training worker is fitting this configuration.'
    })
    e.state = queued.length ? 'running' : 'completed'
    e.nextAt = at + e.cadence
    if (!queued.length) {
      e.finalized = true
      e.finishedAt = at
    }
  }
  for (const j of db.jobs) {
    if (j.state === 'blocked' && !evaluationIssue(db, j.modelId, j.evaluationId)) {
      retryJob(db, j.id, at)
      changed = true
    }
    if (j.state !== 'running' || j.dueAt > at) continue
    const m = byId(db.models, j.modelId),
      evaluation = byId(db.evaluations, j.evaluationId)
    changed = true
    j.finishedAt = at
    const issue = evaluationIssue(db, m.id, evaluation.id)
    if (issue || m.fixtureScore === undefined) {
      j.state = 'blocked'
      j.reason = issue
      continue
    }
    if (m.failOnce && j.attempts === 1) {
      j.state = 'failed'
      j.reason = 'Simulated worker interrupted during artifact loading. Retry this evaluation.'
      continue
    }
    const base =
      m.fixtureMetric === j.metric
        ? m.fixtureScore
        : j.metric === 'rmse'
          ? 10 + m.fixtureScore / 10
          : 0.5 + m.fixtureScore / 100
    j.state = 'completed'
    j.evidenceKind = 'simulated'
    j.score = new Decimal(base).plus(evaluation.offset).toNumber()
    j.reason = 'Held-out evaluation completed.'
  }
  for (const e of db.experiments) {
    if (!e.finalized || e.state !== 'completed' || e.winnerId) continue
    const ranked = eligibleTrials(db, e)
    if (!ranked.length) continue
    e.winnerId = ranked[0].modelId
    e.rankedTrialIds = ranked.map((t) => t.id)
    changed = true
  }
  const winners = new Set(db.experiments.map((e) => e.winnerId))
  const decided = new Set(db.decisions.map((d) => d.challengerId))
  const before = db.jobs.length + db.decisions.length
  for (const model of db.models) {
    if (
      (model.pipelineVersion || winners.has(model.id)) &&
      !decided.has(model.id) &&
      activePolicy(db, byId(db.projects, model.projectId)).evaluationId
    )
      commitComparison(db, model, at)
  }
  return changed || before !== db.jobs.length + db.decisions.length
}
export function archiveModel(db: Database, id: string) {
  const model = byId(db.models, id)
  if (byId(db.projects, model.projectId).championId === id)
    throw Error('The current champion must stay available.')
  model.archived = !model.archived
}
export function exportHandoff(
  db: Database,
  modelId: string,
  exported = Date.now(),
  decisionId?: string,
) {
  const m = byId(db.models, modelId),
    d = decisionId ? byId(db.decisions, decisionId) : selectedBy(db, m.id)
  if (!d || d.championId !== modelId || !m.training)
    throw Error('This model has no recorded selection as champion.')
  const dataset = byId(db.datasets, m.training.datasetId),
    split = byId(db.assignments, m.training.assignmentId)
  const evaluation = byId(db.evaluations, d.evaluationId),
    assignment = byId(db.assignments, evaluation.assignmentId)
  const evidence =
    d.evidence?.challenger.modelId === modelId ? d.evidence.challenger : d.evidence?.incumbent
  const objects = evidence?.measurement?.proof?.objects
  const generations = objects
    ? Object.fromEntries(Object.entries(objects).map(([role, pin]) => [role, pin.generation]))
    : m.artifactManifest &&
      Object.fromEntries(m.artifactManifest.objects.map((o) => [o.role, o.generation]))
  return {
    schema_version:
      d.evidence && !d.historical && db.mode !== 'demo' ? '3.0' : m.pipelineVersion ? '2.0' : '1.0',
    project_id: m.projectId,
    champion_revision: d.revision,
    model_version_id: m.id,
    ...(m.pipelineVersion && { pipeline_model_version_id: m.pipelineVersion }),
    ...(m.experimentId && { experiment_id: m.experimentId }),
    ...(m.trialId && { trial_id: m.trialId }),
    artifacts: {
      ...m.artifacts,
      ...(generations && { object_generations: generations }),
    },
    runtime: { ...m.runtime },
    training_data: {
      dataset_version_id: dataset.id,
      snapshot_manifest_uri: dataset.manifest,
      snapshot_manifest_generation: dataset.manifestGeneration,
      split_definition_id: split.definitionId,
      split_version_id: split.id,
      split_manifest_uri: split.manifest,
      split_manifest_generation: split.generation,
    },
    evaluation: {
      version_id: evaluation.id,
      dataset_version_id: evaluation.datasetId,
      snapshot_manifest_uri: byId(db.datasets, evaluation.datasetId).manifest,
      snapshot_manifest_generation: byId(db.datasets, evaluation.datasetId).manifestGeneration,
      split_version_id: evaluation.assignmentId,
      split_manifest_generation: assignment.generation,
      split_manifest_uri: assignment.manifest,
      scoring_version_id: evaluation.scoringId,
      target: evaluation.target,
      prediction_horizon_days: evaluation.horizon,
    },
    selection: {
      ...(d.evidence && { evidence_kind: decisionKind(d), evidence: structuredClone(d.evidence) }),
      decision_id: d.id,
      policy_version_id: d.policy.id,
      metric: d.policy.metric,
      direction: d.policy.direction,
      score: d.score,
      previous_champion_score: d.previousScore,
      previous_champion_id: d.previousChampionId,
      minimum_improvement: { mode: d.policy.mode, value: d.policy.threshold },
      observed_improvement: d.improvement,
      relative_improvement_pct: d.percentage,
      selected_at: new Date(d.at).toISOString(),
    },
    ...((m.trialId || m.vertexSource?.recipe || Object.keys(m.parameters).length) && {
      parameters: { ...m.parameters },
    }),
    provenance: {
      ...m.provenance,
      ...(m.vertexSource?.recipe && {
        training_recipe: { ...m.vertexSource.recipe },
        binding_revision: m.vertexSource.binding,
        vertex_job: m.vertexSource.run,
        nomination_report: {
          uri: m.vertexSource.uri,
          generation: m.vertexSource.generation,
          sha256: m.vertexSource.sha256,
        },
        ...(m.vertexSource.experiment && { exploration_id: m.vertexSource.experiment }),
      }),
    },
    exported_at: new Date(exported).toISOString(),
  }
}
