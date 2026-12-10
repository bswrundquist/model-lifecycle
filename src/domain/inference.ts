export interface InferenceState {
  status: 'ready' | 'running' | 'verified' | 'failed' | 'reference'
  project: string
  replayBlocked?: string
  version: string
  image: string
  day: string
  expected: number
  execution?: string
  executionUrl?: string
  finished?: string
  tableUrl: string
  detail?: string
  receipt?: {
    persisted: number
    inserted: number
    duplicates: number
    sha256: string
    writer: string
    knownScore: number
  }
}
