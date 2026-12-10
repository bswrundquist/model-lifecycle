/**
 * QA and Prod repeat the Dev work: train with the champion's recipe on the data promoted to that
 * environment, then score the new model on the environment's own held-out patients. The project's
 * champion rule decides whether the environment passes, against that environment's current champion.
 */
import type { HorizonInput, StageBinding } from './bindings'
import { applyThreshold } from './engine'
import { stageName } from './cloud'
import type { EnvironmentHandoff, Destination } from './environments'
import type { RecipeIdentity } from './pipelines'
import type { HeldOutResult } from './vertex'
import { activePolicy, byId, type Database, type Policy } from './types'

export interface EnvironmentRun {
  /** Vertex job ID, also the launch receipt ID. */
  launchId: string
  /** Full Vertex resource name. */
  run: string
  submittedAt: string
  recipe: RecipeIdentity
  parameters: Record<string, number>
  /** Set when the Dev champion predates recipe records and the environment's baseline was used. */
  recipeNote?: string
}

export interface EnvironmentScore {
  modelVersion: string
  score: number
  rows: number
}

export interface EnvironmentEvaluation {
  outcome: 'passed' | 'failed'
  reason: string
  metric: string
  /** The model trained in this environment, scored on this environment's held-out patients. */
  measurement: HeldOutResult
  /** Validation score reported by the environment's training run, when available. */
  validation?: { score: number; rows: number }
  /** The Dev champion's selection score, for comparison only. */
  dev: EnvironmentScore
  /** This environment's current champion, scored on the same held-out patients. */
  incumbent?: EnvironmentScore & { handoffId: string }
  improvement: number | null
  recorded_at: string
}

export interface StageRecipe {
  recipe: RecipeIdentity
  parameters: Record<string, number>
  note?: string
}

type Champion = EnvironmentHandoff['champion']

/** The exact Dev training recipe, pointed at the environment's own copy of the same template. */
export function stageRecipe(champion: Champion, binding: StageBinding): StageRecipe {
  const digest = binding.template.split(':').at(-1) ?? ''
  const recorded = champion.provenance.training_recipe as RecipeIdentity | undefined
  const parameters = { ...((champion.parameters as Record<string, number> | undefined) ?? {}) }
  if (recorded) {
    if (recorded.digest !== digest)
      throw Error(
        `${stageName[binding.stage as Destination]} has no copy of pipeline template ${recorded.digest.slice(0, 12)}. ` +
          `Publish it to ${binding.project}'s Artifact Registry, then retry.`,
      )
    return {
      recipe: { ...recorded, id: recorded.source === 'Built-in' ? 'baseline-' + binding.revision : recorded.id, template: binding.template },
      parameters,
    }
  }
  if (champion.runtime.framework !== 'nearest-centroid')
    throw Error('This champion has no recorded training recipe. Retrain it in Dev with a registered pipeline.')
  return {
    recipe: {
      id: 'baseline-' + binding.revision,
      name: 'Hospitalization baseline',
      version: 'v1',
      owner: 'Model Lifecycle',
      source: 'Built-in',
      family: 'nearest-centroid',
      template: binding.template,
      digest,
    },
    parameters: {},
    note: 'The Dev champion predates recipe records, so this run uses the built-in baseline for the same model family.',
  }
}

/** Horizon-style pins for the data promoted with this handoff. */
export function stagePins(handoff: EnvironmentHandoff, binding: StageBinding) {
  const promoted = handoff.promotedData
  if (!promoted) throw Error('Prepare a new handoff: this one predates data promotion.')
  const bound = binding.horizons[handoff.projectId]
  const sameAsBound =
    bound &&
    bound.dataset.uri === promoted.dataset.uri &&
    bound.dataset.generation === promoted.dataset.generation &&
    bound.assignment.uri === promoted.split.uri &&
    bound.assignment.generation === promoted.split.generation
  const input = promoted.input ?? (sameAsBound ? bound.input : undefined)
  const receipt = promoted.registration ?? (sameAsBound ? bound.receipt : undefined)
  if (!input || !receipt)
    throw Error('This handoff has no training inputs in ' + binding.project + '. Prepare a new handoff to publish them.')
  const pins: HorizonInput = {
    ...(bound?.target && { target: bound.target }),
    ...(bound?.horizon !== undefined && { horizon: bound.horizon }),
    ...(bound?.scoringSpecs && { scoringSpecs: bound.scoringSpecs }),
    url: bound?.url ?? '',
    receipt,
    input,
    dataset: promoted.dataset,
    assignment: promoted.split,
  }
  return pins
}

export function datasetIds(pins: HorizonInput) {
  return {
    dataset: 'gcs-dataset-' + pins.dataset.sha256,
    split: 'gcs-split-' + pins.assignment.uri.split('/').at(-2),
  }
}

/** The environment's current champion: the latest earlier handoff that passed there. */
export function environmentIncumbent(db: Database, handoff: EnvironmentHandoff) {
  return (db.environmentHandoffs ?? [])
    .filter(
      (h) =>
        h.projectId === handoff.projectId &&
        h.stage === handoff.stage &&
        h.id !== handoff.id &&
        h.createdAt <= handoff.createdAt &&
        h.evaluation?.outcome === 'passed',
    )
    .at(-1)
}

/** Dev's score for the champion this handoff carries, from its selection decision. */
export function devScore(champion: Champion): EnvironmentScore {
  const evidence = champion.selection.evidence
  const side =
    evidence?.challenger.modelId === champion.model_version_id ? evidence.challenger : evidence?.incumbent
  return {
    modelVersion: champion.pipeline_model_version_id ?? champion.model_version_id,
    score: side?.measurement?.score ?? champion.selection.score,
    rows: side?.measurement?.rows ?? 0,
  }
}

export function judge(
  policy: Pick<Policy, 'direction' | 'threshold' | 'mode' | 'label'>,
  stage: Destination,
  score: number,
  incumbent: EnvironmentScore | undefined,
) {
  const threshold = applyThreshold(score, incumbent?.score ?? null, policy)
  const env = stageName[stage]
  const rule =
    policy.mode === 'absolute'
      ? policy.threshold.toFixed(3)
      : policy.threshold + '%'
  const reason = !incumbent
    ? `First ${env} champion. The model trained in ${env} scored ${score.toFixed(4)} ${policy.label} on ${env}'s held-out patients.`
    : threshold.promote
      ? `Beats ${env}'s current champion (${incumbent.score.toFixed(4)}) by at least ${rule}.`
      : `Does not beat ${env}'s current champion (${incumbent.score.toFixed(4)}) by at least ${rule}.`
  return { outcome: threshold.promote ? ('passed' as const) : ('failed' as const), reason, improvement: threshold.improvement }
}

function latestOfStage(db: Database, handoff: EnvironmentHandoff) {
  return (db.environmentHandoffs ?? []).findLast(
    (h) => h.projectId === handoff.projectId && h.stage === handoff.stage,
  )
}

export function environmentRunProblem(db: Database, handoff: EnvironmentHandoff): string {
  if (latestOfStage(db, handoff)?.id !== handoff.id) return 'A newer handoff replaced this one.'
  if (handoff.evaluation) return 'This handoff already has an evaluation.'
  if (handoff.stage === 'prod') {
    const qa = handoff.qaHandoffId && byId(db.environmentHandoffs ?? [], handoff.qaHandoffId)
    const latestQa = (db.environmentHandoffs ?? []).findLast(
      (h) => h.projectId === handoff.projectId && h.stage === 'qa',
    )
    if (!qa || qa.evaluation?.outcome !== 'passed' || latestQa?.id !== qa.id)
      return 'QA must pass on its latest handoff before Prod can train.'
  }
  return ''
}

export function recordEnvironmentRun(db: Database, handoffId: string, run: EnvironmentRun) {
  const handoff = byId(db.environmentHandoffs ?? [], handoffId)
  const problem = environmentRunProblem(db, handoff)
  if (problem) throw Error(problem)
  handoff.environmentRun = run
  return handoff
}

export function recordEnvironmentEvaluation(
  db: Database,
  handoffId: string,
  evaluation: EnvironmentEvaluation,
) {
  const handoff = byId(db.environmentHandoffs ?? [], handoffId)
  const problem = environmentRunProblem(db, handoff)
  if (problem) throw Error(problem)
  if (!handoff.environmentRun) throw Error('Train in ' + stageName[handoff.stage] + ' before evaluating.')
  handoff.evaluation = evaluation
  return handoff
}

/** Demo rehearsal: simulate the environment's training run and held-out evaluation. */
export function simulateEnvironment(
  db: Database,
  handoffId: string,
  outcome: 'passed' | 'failed',
  at = Date.now(),
) {
  const handoff = byId(db.environmentHandoffs ?? [], handoffId)
  const problem = environmentRunProblem(db, handoff)
  if (problem) throw Error(problem)
  const p = byId(db.projects, handoff.projectId)
  const policy = activePolicy(db, p)
  const dev = devScore(handoff.champion)
  const env = stageName[handoff.stage]
  const incumbent = environmentIncumbent(db, handoff)?.evaluation
  const base = incumbent?.measurement.score ?? dev.score
  const step = policy.mode === 'absolute' ? policy.threshold : (Math.abs(base) * policy.threshold) / 100
  const sign = policy.direction === 'maximize' ? 1 : -1
  const score = incumbent
    ? base + sign * (outcome === 'passed' ? step * 1.5 : -step)
    : outcome === 'passed'
      ? dev.score - sign * 0.002
      : Number.NaN
  const id = handoff.stage + '-' + handoff.id
  handoff.environmentRun = {
    launchId: 'demo-' + id,
    run: 'demo://' + handoff.stage + '/runs/' + id,
    submittedAt: new Date(at).toISOString(),
    recipe: {
      id: 'demo-baseline',
      name: 'Hospitalization baseline',
      version: 'v1',
      owner: 'Model Lifecycle',
      source: 'Built-in',
      family: 'nearest-centroid',
      template: 'demo://templates/baseline',
      digest: 'demo',
    },
    parameters: {},
  }
  const measurement: HeldOutResult = {
    modelVersion: handoff.champion.pipeline_model_version_id + '-' + handoff.stage,
    datasetId: 'demo-' + handoff.stage + '-dataset',
    splitId: 'demo-' + handoff.stage + '-split',
    scoringId: 'scoring-v1',
    metric: policy.metric,
    score: Number.isFinite(score) ? Number(score.toFixed(6)) : 0,
    rows: dev.rows || 1000,
  }
  const verdict = Number.isFinite(score)
    ? judge(policy, handoff.stage, measurement.score, incumbent && { ...incumbent.measurement, modelVersion: incumbent.measurement.modelVersion })
    : { outcome: 'failed' as const, reason: `Simulated failure: the ${env} training run produced no usable model.`, improvement: null }
  handoff.evaluation = {
    ...verdict,
    metric: policy.metric,
    measurement,
    dev,
    ...(incumbent && {
      incumbent: {
        handoffId: environmentIncumbent(db, handoff)!.id,
        modelVersion: incumbent.measurement.modelVersion,
        score: incumbent.measurement.score,
        rows: incumbent.measurement.rows,
      },
    }),
    recorded_at: new Date(at).toISOString(),
  }
  return handoff
}
