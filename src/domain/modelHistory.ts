import { releaseModels } from './releases'
import type { Database, Model } from './types'

export interface CandidateRun {
  model: Model
  at: number
  dateLabel: 'Trained' | 'Registered'
  month: string
}

export function candidateHistory(db: Database, projectId: string): CandidateRun[] {
  const trials = new Map(db.trials.map((trial) => [trial.id, trial]))
  return releaseModels(db, projectId).map((model): CandidateRun => {
    const completed = Date.parse(model.vertexSource?.completedAt ?? '')
    const finished = Number.isFinite(completed) ? completed : trials.get(model.trialId ?? '')?.finishedAt
    const at = finished ?? model.createdAt
    return { model, at, dateLabel: finished === undefined ? 'Registered' : 'Trained', month: new Date(at).toISOString().slice(0, 7) }
  }).sort((a, b) => b.at - a.at || b.model.createdAt - a.model.createdAt)
}

export function monthName(month: string): string {
  return new Date(month + '-01T00:00:00Z').toLocaleDateString('en-US', {
    month: 'long', year: 'numeric', timeZone: 'UTC',
  })
}
