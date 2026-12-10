import { z } from 'zod'
import { sampleFraction } from './spaces'
import { reviewSchema, type RecipeIdentity } from './pipelines'
import type { ChallengerReport } from './releases'
import type { ObjectPin } from './evidence'
import type { VertexSource } from './vertex'

export const explorationSchema = z.strictObject({
  id: z.string().uuid(),
  review: reviewSchema,
  versions: z.array(z.string()).min(1),
  perFamily: z.number().int().min(1).max(3),
  concurrency: z.number().int().min(1).max(4),
  minutes: z.number().int().min(1).max(120),
  sampler: z.literal(true).optional(),
  allVersions: z.literal(true).optional(),
}).refine((r) => r.allVersions ? !r.sampler && r.perFamily === 1 : r.versions.length <= 8,
  'Choose up to eight recipes or review all enabled versions with one fit each.')
export type ExplorationRequest = z.infer<typeof explorationSchema>
export interface TrialMeasurement {
  score: number
  metric: string
  scorer: string
  dataset: string
  split: string
  target: string
  population: string
  rows: number
  patients: number
  positives: number
  bundle: ObjectPin
}
export interface LiveTrial {
  id: string
  run: string
  recipe: RecipeIdentity
  parameters: Record<string, number>
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  error?: string
  seconds?: number
  fitSeconds?: number
  result?: TrialMeasurement
  report?: ChallengerReport
  source?: VertexSource
}
export interface Exploration {
  request: ExplorationRequest
  target: string
  horizon: number
  metric: string
  direction: 'maximize' | 'minimize'
  scorer: string
  seed: number
  created: number
  deadline: number
  stopRequestedAt?: number
  counts: { rows: number; patients: number; positives: number }
  trials: LiveTrial[]
  state: 'running' | 'review' | 'closed' | 'nominated'
  nomination?: { trial: string; model: string; reason: string; partial: boolean }
}
export function configurations(
  defaults: Record<string, number>,
  perFamily: number,
  sampler = false,
): Record<string, number>[] {
  if ('seed' in defaults) defaults = { ...defaults, seed: 42 }
  if (!('trees' in defaults && 'depth' in defaults && 'seed' in defaults)) return [defaults]
  if (sampler) {
    const depths = new Set([
      defaults.depth,
      Math.max(1, defaults.depth - 2),
      Math.min(12, defaults.depth + 2),
    ])
    const trees = new Set([
      defaults.trees,
      Math.max(1, Math.floor(defaults.trees / 2)),
      Math.min(256, defaults.trees * 2),
    ])
    const remaining = [...depths]
      .flatMap((depth) => [...trees].map((trees) => ({ ...defaults, depth, trees })))
      .filter((v) => v.depth !== defaults.depth || v.trees !== defaults.trees)
    const selected = [defaults]
    while (selected.length < perFamily && remaining.length) {
      const index = Math.floor(
        sampleFraction(defaults.seed + selected.length, 0) * remaining.length,
      )
      selected.push(remaining.splice(index, 1)[0])
    }
    return selected
  }
  return [
    defaults,
    ...[Math.min(12, defaults.depth + 2), Math.max(1, defaults.depth - 2)]
      .filter((d) => d !== defaults.depth)
      .map((depth) => ({ ...defaults, depth })),
  ].slice(0, perFamily)
}
export function eligibleTrials(e: Exploration): LiveTrial[] {
  const complete = e.trials.filter(
    (t) => t.state === 'succeeded' && t.source && t.report && t.result,
  )
  const population = new Set(complete.map((t) => t.result!.population))
  if (population.size !== 1) return []
  return complete
    .filter((t) => {
      const v = t.result!
      return (
        v.metric === e.metric &&
        v.scorer === e.scorer &&
        v.dataset === e.request.review.dataset &&
        v.split === e.request.review.split &&
        v.target === e.target &&
        v.rows === e.counts.rows &&
        v.patients === e.counts.patients &&
        v.positives === e.counts.positives &&
        Number.isFinite(v.score)
      )
    })
    .sort(
      (a, b) =>
        (e.direction === 'maximize' ? -1 : 1) * (a.result!.score - b.result!.score) ||
        a.id.localeCompare(b.id),
    )
}

export function compareExplorations(explorations: Exploration[]) {
  if (explorations.length < 2) return null
  const rows = explorations.map((exploration) => ({
    exploration,
    ranked: eligibleTrials(exploration),
  }))
  const first = rows[0].exploration
  const reference = rows[0].ranked[0]?.result
  if (!reference) return null
  const compatible = rows.every(({ exploration: e, ranked }) => {
    const result = ranked[0]?.result
    return (
      e.state !== 'running' &&
      !!result &&
      e.request.review.project === first.request.review.project &&
      e.target === first.target &&
      e.horizon === first.horizon &&
      e.direction === first.direction &&
      e.metric === first.metric &&
      e.scorer === first.scorer &&
      e.request.review.dataset === first.request.review.dataset &&
      e.request.review.split === first.request.review.split &&
      result.population === reference.population &&
      result.rows === reference.rows &&
      result.patients === reference.patients &&
      result.positives === reference.positives
    )
  })
  if (!compatible) return null
  const direction = first.direction === 'maximize' ? -1 : 1
  return rows.sort((a, b) => direction * (a.ranked[0].result!.score - b.ranked[0].result!.score))
}
