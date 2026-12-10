import approved from '../../infra/approved-comparisons.json' with { type: 'json' }
import type { ObjectPin } from './evidence'
import type { HeldOutResult } from './vertex'

export interface ApprovedRelocation {
  project: string
  target: string
  horizon: number
  approvedBy: string
  evidence: ObjectPin
  source: { dataset: string; split: string }
  destination: { dataset: string; split: string }
  population: string
  scoringSpec: string
  rows: number
}
export function approvedFor(
  result: HeldOutResult,
  dataset: string,
  split: string,
  approvals: readonly ApprovedRelocation[] = approved,
): boolean {
  const p = result.proof
  if (!p) return false
  if (dataset === result.datasetId && split === result.splitId) return true
  return approvals.some(
    (a) =>
      a.project === p.modelProject &&
      a.target === p.target &&
      a.horizon === p.horizon &&
      a.approvedBy.trim() &&
      a.evidence.uri.startsWith('gs://') &&
      /^[1-9]\d*$/.test(a.evidence.generation) &&
      /^[a-f0-9]{64}$/.test(a.evidence.sha256) &&
      a.population === p.populationSha256 &&
      a.scoringSpec === p.scoringSpec.sha256 &&
      a.rows === result.rows &&
      a.source.dataset === result.datasetId &&
      a.source.split === result.splitId &&
      a.destination.dataset === dataset &&
      a.destination.split === split,
  )
}
