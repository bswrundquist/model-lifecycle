import type { ChallengerReport } from './releases'

export interface VertexConnection {
  binding?: string
  project: string
  region: string
  modelProject: string
  runner: string
  root: string
}
export interface VertexSource {
  recipe?: import('./pipelines').RecipeIdentity
  experiment?: string
  parameters?: Record<string, number>
  binding?: string
  completedAt?: string
  run: string
  uri: string
  generation: string
  sha256: string
}
export interface VertexRun {
  name: string
  state: string
  displayName?: string
  createdAt?: string
  failure?: string
  error?: string
  source?: VertexSource
  report?: ChallengerReport
  trainingMetrics?: { rows: number; positives: number }
  validation?: { metric: 'roc_auc'; score: number; rows: number }
}
export interface VertexFeed {
  connection: VertexConnection
  runs: VertexRun[]
  checkedAt: number
}

export function vertexConsole(run: string) {
  const match = /^projects\/([\w-]+)\/locations\/([\w-]+)\/pipelineJobs\/([\w-]+)$/.exec(run)
  return match
    ? `https://console.cloud.google.com/vertex-ai/locations/${match[2]}/pipelines/runs/${match[3]}?project=${match[1]}`
    : undefined
}

export interface HeldOutResult {
  proof?: import('./evidence').MeasurementProof
  modelVersion: string
  datasetId: string
  splitId: string
  scoringId: string
  metric: string
  score: number
  rows: number
}
