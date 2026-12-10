import type { HeldOutResult, VertexSource } from './vertex'
import type { ObjectPin } from './evidence'

export function referenceMeasurement(project: string): string | undefined {
  if (project === 'hospitalization-60d') return 'infra/migration/measurement-60d.json'
  if (project === 'hospitalization-90d') return 'infra/migration/measurement-90d.json'
}

export interface ReplayResult {
  training_rows: number
  held_out_rows: number
  held_out_patients: number
  roc_auc: number
  model: ObjectPin
  bundle: ObjectPin
  training_input: ObjectPin
  measurement: ObjectPin
  first_prediction: { features: Record<string, number>; risk_score: number }
}

export interface ReplayRecord {
  binding: { modelProject: string }
  nomination: VertexSource
  measurement: HeldOutResult
}

export interface VerificationState {
  run?: string
  record?: ReplayRecord
  reason?: string
  running?: boolean
  checkedAt?: number
  result?: ReplayResult
  error?: string
}
