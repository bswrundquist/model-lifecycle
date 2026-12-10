import { hospitalizationFamily, admissionOutcome, hospitalHorizons, resolveProjectNames } from './families'
import { addEvaluation, defaultSplit, discoverDataset, saveSplit } from './data'
import { normalizeCloudProjects } from './cloud'
import { activeBinding, inputContract } from './bindings'
import {
  advance,
  artifactSet,
  finishTrial,
  launch,
  setPolicy,
  type LaunchInput,
  type PolicyInput,
} from './engine'
import { challengerExample, submitChallenger } from './releases'
import { defaultParameters, saveSpace } from './spaces'
import { activePolicy, byId, trialsOf, uid } from './types'
import type { CloudProjects, Database, Direction, Project, ThresholdMode } from './types'

export interface NewProject {
  projectId?: string
  family?: string
  outcome?: string
  cloudProjects?: CloudProjects
  name: string
  target: string
  kind: Project['kind']
  horizon: number
  metric: string
  label: string
  direction: Direction
  mode: ThresholdMode
  threshold: number
  evaluation: 'initial' | 'refresh'
}
export function createProject(db: Database, input: NewProject, id = input.projectId?.trim() || uid('project')) {
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(id) || ['projects', 'families'].includes(id) || Object.hasOwn(Object.prototype, id))
    throw Error('Choose a unique project ID starting with a lowercase letter, using up to 63 lowercase letters, digits or hyphens. The workspace reserves “projects” and “families”.')
  if (db.projects.some((project) => project.id === id))
    throw Error('This project ID already exists. Open that project to register another snapshot.')
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(input.target))
    throw Error('Enter a valid target column identifier.')
  if (!Number.isInteger(input.horizon) || input.horizon < 0)
    throw Error('Prediction horizon must be a non-negative whole number of days.')
  const bound = inputContract(id, activeBinding('dev').horizons[id])
  if (db.mode === 'live' && bound && (input.kind !== 'Binary classification' ||
      input.target !== bound.target || input.horizon !== bound.horizon))
    throw Error('This Dev project ID is bound to binary target ' + bound.target + ' at ' + bound.horizon + ' days. Match the publication or choose another ID.')
  const p: Project = {
    ...resolveProjectNames(db, input),
    cloudProjects: input.cloudProjects && normalizeCloudProjects(input.cloudProjects),
    id,
    target: input.target,
    horizon: input.horizon,
    kind: input.kind,
    policyId: '',
    championId: null,
    revision: 0,
  }
  db.projects.push(p)
  if (p.family || db.mode === 'live') {
    const { metric, label, direction, threshold, mode } = input
    setPolicy(db, p, { metric, label, direction, threshold, mode, evaluationId: '' })
    return p
  }
  const temporal = p.kind === 'Time series forecasting'
  const dataset = discoverDataset(
    db,
    p,
    temporal ? 'Daily treatment volumes' : 'Patient encounters',
    'gs://demo-model-lifecycle/data/' + p.id + '/*.parquet',
  )
  db.datasets.push(dataset)
  const split = saveSplit(
    db,
    dataset.id,
    temporal ? 'Chronological windows' : 'Patient ID holdout',
    defaultSplit(dataset, p),
  )
  const evaluation = addEvaluation(db, p, split.id, 'scoring-v1')
  const active =
    input.evaluation === 'initial' ? evaluation : addEvaluation(db, p, split.id, 'scoring-v2')
  const policy: PolicyInput = {
    metric: input.metric,
    label: input.label,
    direction: input.direction,
    threshold: input.threshold,
    mode: input.mode,
    evaluationId: active.id,
  }
  setPolicy(db, p, policy)
  return p
}
function seedTuningEvidence(db: Database, p: Project) {
  saveSpace(
    db,
    p.id,
    p.kind === 'Time series forecasting' ? 'Forecasting tree search' : 'XGBoost tree search',
    defaultParameters,
  )
  saveSpace(db, p.id, 'Regularization search', [
    defaultParameters[0],
    defaultParameters[4],
    { name: 'use_weights', type: 'boolean', description: 'Enable sample weighting.' },
    { name: 'booster', type: 'fixed', value: 'gbtree', description: 'Tree boosting runtime.' },
  ])
}
export function launchDefaults(db: Database, p: Project, originalId?: string): LaunchInput {
  const original = originalId ? byId(db.experiments, originalId) : undefined
  const ev = byId(db.evaluations, activePolicy(db, p).evaluationId)
  return {
    name: original
      ? original.name + ' (rerun)'
      : p.kind === 'Time series forecasting'
        ? 'Temporal boosting sweep'
        : p.id === 'hospitalization-30d'
          ? 'Hospitalization challenger sweep'
          : p.name + ' challenger sweep',
    description: original?.description ?? '',
    family: original?.family ?? 'XGBoost',
    template: original?.template ?? 'vertex-tabular-hpo-v4',
    datasetId: original?.context.datasetId || ev.datasetId,
    assignmentId: original?.context.assignmentId || ev.assignmentId,
    searchSpaceId:
      db.spaces.find((s) => s.id === original?.searchSpaceId && !s.archived)?.id ??
      db.spaces.find((s) => s.projectId === p.id && !s.archived)?.id ??
      '',
    budget: original?.budget ?? 12,
    timeout: original?.timeout,
    pipelineArgs: original?.pipelineArgs ?? {},
    sourceId: originalId,
  }
}
function history(
  db: Database,
  p: Project,
  name: string,
  modelName: string,
  day: string,
  score: number,
  budget: number,
) {
  const at = Date.parse(day + 'T14:00:00Z'),
    e = launch(db, p, { ...launchDefaults(db, p), name, budget }, at)
  trialsOf(db, e.id).forEach((t) => {
    t.startedAt = at + t.number * 20000
    if (t.number === 3 && budget > 4) {
      t.state = 'pruned'
      t.log = 'Early stopping on validation loss.'
      t.duration = 31
      t.finishedAt = t.startedAt + 31000
      return
    }
    if (t.number === 5 && budget > 6) {
      t.state = 'failed'
      t.log = 'Simulated training worker exhausted its memory allocation.'
      t.duration = 42
      t.finishedAt = t.startedAt + 42000
      return
    }
    const delta = Math.abs(t.number - (budget - 1))
    const val =
      p.kind === 'Time series forecasting'
        ? +(score - 0.15 + delta * 0.17).toFixed(3)
        : +(score + 0.021 - delta * 0.0017).toFixed(4)
    finishTrial(db, e, t, t.startedAt + 81000 + 7000 * t.number, {
      score: val,
      base: score,
      name: delta ? undefined : modelName,
    })
  })
  e.finalized = true
  e.state = 'completed'
  e.finishedAt = at + 900000
  advance(db, e.finishedAt)
  advance(db, e.finishedAt + 5000)
}
function seedRelease(db: Database, p: Project, name: string, day: string, score: number) {
  const at = Date.parse(day + 'T14:00:00Z'),
    version = p.id + '-' + day
  const example = challengerExample(db, p),
    artifacts = artifactSet(version, at)
  const folder = artifacts.model_uri.slice(0, artifacts.model_uri.lastIndexOf('/') + 1)
  const model = submitChallenger(
    db,
    p.id,
    {
      ...example,
      name,
      model_version_id: version,
      artifacts,
      pipeline_run_ref: example.pipeline_run_ref.replace(/[^/]+$/, 'demo-' + version),
      runtime: { framework: 'xgboost', environment_uri: folder + 'environment.json' },
      notebook_uri: folder + 'report.html',
    },
    at,
  )
  model.fixtureScore = score
  advance(db, at + 5000)
}
function emptyDatabase(): Database {
  return {
    schema: 1,
    projects: [],
    policies: [],
    datasets: [],
    definitions: [],
    assignments: [],
    manifests: {},
    evaluations: [],
    spaces: [],
    experiments: [],
    trials: [],
    models: [],
    jobs: [],
    decisions: [],
  }
}

export function ensureHospitalFamily(db: Database): boolean {
  let changed = false
  for (const horizon of hospitalHorizons) {
    const id = 'hospitalization-' + horizon + 'd'
    const existing = db.projects.find(p => p.id === id)
    if (existing) {
      if (!existing.family) {
        existing.family = hospitalizationFamily
        existing.outcome = admissionOutcome
        changed = true
      }
      continue
    }
    createProject(db, {
      name: horizon === 30 ? hospitalizationFamily : hospitalizationFamily + ' · ' + horizon + ' days',
      family: hospitalizationFamily, outcome: admissionOutcome, horizon, target: 'hospitalized_' + horizon + 'd',
      kind: 'Binary classification', metric: 'roc_auc', label: 'ROC AUC', direction: 'maximize',
      mode: 'absolute', threshold: 0.01, evaluation: 'initial',
    }, id)
    changed = true
  }
  return changed
}

export function makeFreshWorkspace(): Database {
  const db = emptyDatabase()
  db.mode = 'live'
  ensureHospitalFamily(db)
  return db
}

export function makeSeed(): Database {
  const db = emptyDatabase()
  db.mode = 'demo'
  const clinical = createProject(
    db,
    {
      name: 'Hospitalization Risk',
      target: 'hospitalized_30d',
      kind: 'Binary classification',
      horizon: 30,
      metric: 'roc_auc',
      label: 'ROC AUC',
      direction: 'maximize',
      mode: 'absolute',
      threshold: 0.01,
      evaluation: 'initial',
    },
    'hospitalization-30d',
  )
  const forecast = createProject(
    db,
    {
      name: 'Treatment Volume',
      target: 'treatment_volume',
      kind: 'Time series forecasting',
      horizon: 1,
      metric: 'rmse',
      label: 'RMSE',
      direction: 'minimize',
      mode: 'absolute',
      threshold: 0.2,
      evaluation: 'initial',
    },
    'treatment-volume',
  )
  seedTuningEvidence(db, clinical)
  seedTuningEvidence(db, forecast)
  seedRelease(db, clinical, 'XGBoost v1.0', '2026-11-03', 0.754)
  seedRelease(db, clinical, 'XGBoost v1.2', '2026-11-09', 0.769)
  seedRelease(db, clinical, 'XGBoost v1.3', '2026-11-15', 0.772)
  history(db, clinical, 'XGBoost depth sweep', 'XGBoost v1.5', '2026-11-21', 0.786, 12)
  seedRelease(db, clinical, 'XGBoost v1.7', '2026-11-27', 0.791)
  seedRelease(db, clinical, 'XGBoost v1.8', '2026-12-03', 0.8)
  seedRelease(db, forecast, 'XGBoost v1.0', '2026-11-10', 10.8)
  seedRelease(db, forecast, 'XGBoost v1.2', '2026-11-25', 10.0)
  seedRelease(db, forecast, 'XGBoost v1.3', '2026-12-02', 9.9)
  const abandoned = launch(
    db,
    forecast,
    { ...launchDefaults(db, forecast), name: 'Short-window pilot', budget: 4 },
    Date.parse('2026-11-07T10:00:00Z'),
  )
  abandoned.finalized = true
  abandoned.state = 'cancelled'
  abandoned.finishedAt = abandoned.createdAt + 32000
  trialsOf(db, abandoned.id).forEach((t) => {
    t.state = 'cancelled'
    t.finishedAt = abandoned.finishedAt
    t.log = 'Cancelled before fitting.'
  })
  const origin = Date.parse('2026-11-02T10:00:00Z')
  for (const row of [...db.datasets, ...db.assignments, ...db.evaluations, ...db.spaces, ...db.policies])
    row.createdAt = origin
  for (const d of db.datasets) {
    d.files.forEach((f, i) => {
      f.generation = String(origin * 1000 + i)
    })
    d.manifestGeneration = String(origin * 1000 + d.files.length)
  }
  for (const a of db.assignments) a.generation = String(origin * 1000 + 100)
  ensureHospitalFamily(db)
  return db
}
export function refreshedEvaluation(db: Database, p: Project) {
  const old = activePolicy(db, p),
    ev = byId(db.evaluations, old.evaluationId),
    previous = byId(db.assignments, ev.assignmentId),
    d = byId(db.datasets, ev.datasetId)
  const config = byId(db.definitions, previous.definitionId).config
  if (config.strategy === 'registered')
    throw Error(
      'Import a new GCS registration receipt and select its evaluation version in Project Settings.',
    )
  const snapshot = discoverDataset(db, p, d.name, d.uri, d.id)
  db.datasets.push(snapshot)
  const assignment = saveSplit(db, snapshot.id, previous.name, config, previous.id)
  const evaluation = addEvaluation(db, p, assignment.id, ev.scoringId)
  setPolicy(db, p, {
    metric: old.metric,
    label: old.label,
    direction: old.direction,
    threshold: old.threshold,
    mode: old.mode,
    evaluationId: evaluation.id,
  })
  return evaluation
}
