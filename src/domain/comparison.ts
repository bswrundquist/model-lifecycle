import { matchingJob } from './engine'
import { comparable, validProof, type EvidenceKind } from './evidence'
import type { Database, Decision, EvaluationJob, Model, Policy } from './types'
import type { HeldOutResult } from './vertex'

export interface ComparisonResult {
  score?: number
  kind?: EvidenceKind
  measurement?: HeldOutResult
  state?: EvaluationJob['state']
}

// A recorded decision must remain readable after a job is replaced or removed.
export function comparisonResult(
  db: Database,
  model: Model,
  policy: Policy,
  decision?: Decision,
): ComparisonResult {
  if (decision) {
    const challenger = model.id === decision.challengerId
    if (!challenger && model.id !== decision.previousChampionId) return {}
    const score = challenger ? decision.challengerScore : decision.previousScore
    if (score === null) return {}
    const side = challenger ? decision.evidence?.challenger : decision.evidence?.incumbent
    return { score, kind: side?.kind, measurement: side?.measurement, state: 'completed' }
  }
  const job = matchingJob(db, model.id, policy)
  if (job?.state !== 'completed') return { state: job?.state }
  return { score: job.score, kind: job.evidenceKind, measurement: job.measurement, state: job.state }
}

export function comparableScores(db: Database, models: Model[], results: ComparisonResult[]): boolean {
  if (
    results.length < 2 ||
    models.length !== results.length ||
    results.some((r) => !Number.isFinite(r.score))
  )
    return false
  if (db.mode === 'demo' && results.every((r) => r.kind === 'simulated' && !r.measurement)) return true
  return results.every(
    ({ score, kind, measurement }, i) =>
      kind === 'measured' &&
      !!measurement &&
      measurement.score === score &&
      validProof(models[i], measurement) &&
      results
        .slice(0, i)
        .every((previous) => !!previous.measurement && comparable(previous.measurement, measurement)),
  )
}
