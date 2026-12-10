import { byId, type Database, type Decision, type EvaluationJob } from './types'
import { bindingForRun } from './bindings'
import { side, validPin } from './evidence'
import { ensureHospitalFamily } from './seed'

const lists = [
  'projects',
  'policies',
  'datasets',
  'definitions',
  'assignments',
  'evaluations',
  'spaces',
  'experiments',
  'trials',
  'models',
  'jobs',
  'decisions',
] as const

export function parseWorkspace(raw: string): Database {
  const db: Database = JSON.parse(raw)
  if (
    !db ||
    db.schema !== 1 ||
    !db.manifests ||
    typeof db.manifests !== 'object' ||
    !lists.every(
      (k) =>
        Array.isArray(db[k]) &&
        db[k].every((r) => r && typeof r.id === 'string') &&
        new Set(db[k].map((r) => r.id)).size === db[k].length,
    ) ||
    !db.projects.length
  )
    throw Error('The saved workspace is incomplete. Download the original data for recovery.')
  for (const p of db.projects) {
    if (
      byId(db.policies, p.policyId).projectId !== p.id ||
      (p.championId && byId(db.models, p.championId).projectId !== p.id)
    )
      throw Error('Invalid project history.')
  }
  for (const d of db.decisions) {
    if (
      byId(db.models, d.challengerId).projectId !== d.projectId ||
      byId(db.models, d.championId).projectId !== d.projectId ||
      byId(db.evaluations, d.evaluationId).projectId !== d.projectId ||
      d.policy.projectId !== d.projectId
    )
      throw Error('The decision refers to a different model project.')
  }
  return db
}

function historicalSide(db: Database, d: Decision, id: string, value: number) {
  const model = byId(db.models, id)
  const jobs = db.jobs.filter(
    (j) =>
      j.modelId === id &&
      j.projectId === d.projectId &&
      j.evaluationId === d.evaluationId &&
      j.metric === d.policy.metric &&
      j.state === 'completed' &&
      j.score === value &&
      (j.finishedAt ?? Infinity) <= d.at,
  )
  const j: EvaluationJob | undefined = jobs.length === 1 ? jobs[0] : undefined
  const m = j?.measurement
  const ev = byId(db.evaluations, d.evaluationId)
  const src = model.vertexSource,
    bound = src && bindingForRun(src.run)
  const sourceMatches =
    src &&
    bound &&
    [
      src.run,
      src.run.replace('projects/' + bound.number + '/', 'projects/' + bound.project + '/'),
    ].includes(model.provenance.pipeline_run_ref ?? '')
  const pol = db.policies.find((p) => p.id === d.policy.id)
  const measured =
    sourceMatches &&
    pol &&
    pol.metric === d.policy.metric &&
    pol.evaluationId === d.evaluationId &&
    pol.threshold === d.policy.threshold &&
    d.policy.evaluationId === d.evaluationId &&
    ev.target === model.target &&
    ev.horizon === model.horizon &&
    m &&
    model.vertexSource &&
    validPin(model.vertexSource) &&
    m.modelVersion === model.pipelineVersion &&
    m.score === value &&
    m.splitId === ev.assignmentId &&
    m.datasetId === ev.datasetId &&
    m.metric === d.policy.metric &&
    m.scoringId === ev.scoringId &&
    model.training?.assignmentId === m.splitId &&
    model.training.datasetId === m.datasetId &&
    db.assignments.find((a) => a.id === m.splitId)?.publishedAudit?.counts.held_out_evaluation.rows ===
      m.rows
  const kind = measured
    ? 'measured'
    : j && !model.vertexSource && model.fixtureScore !== undefined
      ? 'simulated'
      : 'legacy-unverified'
  if (j) {
    j.evidenceKind = kind
    return side(j, model)
  }
  return {
    kind: 'legacy-unverified' as const,
    modelId: id,
    modelVersion: model.pipelineVersion ?? id,
    score: value,
    evaluationId: d.evaluationId,
    metric: d.policy.metric,
  }
}

export function migrateHistory(raw: string): Database {
  const db = parseWorkspace(raw)
  db.mode = 'live'
  ensureHospitalFamily(db)
  for (const d of db.decisions) {
    d.historical = true
    d.evidence = {
      challenger: historicalSide(db, d, d.challengerId, d.challengerScore),
      incumbent:
        d.previousChampionId && d.previousScore !== null
          ? historicalSide(db, d, d.previousChampionId, d.previousScore)
          : null,
    }
  }
  for (const m of db.models) {
    m.nominationOrigin = m.vertexSource ? 'vertex' : m.fixtureScore !== undefined ? 'demo' : 'manual'
    if (m.artifactManifest && !db.jobs.some((j) => j.modelId === m.id && j.measurement?.proof))
      delete m.artifactManifest
  }
  db.manualRegistration = true
  return db
}

// Merge complete project histories. Independent edits to the same revision need operator reconciliation.
export function mergeHistory(shared: Database, incoming: Database): Database {
  const db = structuredClone(shared)
  for (const p of incoming.projects) {
    const existing = db.projects.find((x) => x.id === p.id)
    const populated =
      db.models.some((m) => m.projectId === p.id) || db.datasets.some((d) => d.projectId === p.id)
    if (
      existing &&
      populated &&
      p.championId &&
      existing.championId &&
      p.championId !== existing.championId
    )
      throw Error(
        'Both profiles have a different champion for ' +
          p.name +
          '. Export the original profile to reconcile its revision.',
      )
    if (!existing) db.projects.push(p)
    else if (!populated || (!existing.championId && p.championId)) Object.assign(existing, p)
  }
  for (const key of [...lists.filter((k) => k !== 'projects'), 'environmentHandoffs'] as const) {
    const rows: { id: string }[] =
      key === 'environmentHandoffs' ? (db.environmentHandoffs ??= []) : db[key]
    for (const row of incoming[key] ?? []) {
      const old = rows.find((r) => r.id === row.id)
      if (!old) rows.push(row)
      else if (JSON.stringify(old) !== JSON.stringify(row))
        throw Error('Conflicting saved record ' + row.id + '. The source backup is available.')
    }
  }
  for (const [key, value] of Object.entries(incoming.manifests)) {
    if (db.manifests[key] && JSON.stringify(db.manifests[key]) !== JSON.stringify(value))
      throw Error('Conflicting membership ' + key)
    db.manifests[key] = value
  }
  return db
}
