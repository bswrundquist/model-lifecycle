import type { EvidenceKind, SelectionEvidence } from './evidence'
import type { HeldOutResult, VertexSource } from './vertex'
import type { BatchInput } from './batch'
import type { EnvironmentHandoff } from './environments'

export type Direction = 'maximize' | 'minimize'
export type ThresholdMode = 'absolute' | 'percentage'
export type TrialState = 'queued' | 'running' | 'completed' | 'failed' | 'pruned' | 'cancelled'
export type ExperimentState = 'queued' | 'running' | 'completed' | 'cancelled'
export type Source = 'Launched here' | 'Reported externally'
export type Partition = 'Training' | 'Validation' | 'Held-out Evaluation'
export type Values = Record<string, string | number | boolean>
export interface CloudProjects {
  pipelineProjectId: string
  bucketProjectId: string
  bucketName: string
}
export type Environment = 'dev' | 'qa' | 'prod'
export interface EnvironmentResources extends CloudProjects {
  region: string
  artifactProjectId: string
  artifactBucket: string
  bigQueryProjectId: string
  bigQueryDataset: string
  bigQueryJobProjectId: string
}
export interface Project {
  family?: string
  outcome?: string
  id: string
  name: string
  target: string
  horizon: number
  kind: 'Binary classification' | 'Time series forecasting' | 'Regression'
  policyId: string
  championId: string | null
  revision: number
  deliveryCursors?: Record<string, number>
  deliveryCursor?: number
  monthlySnapshotSync?: boolean
  cloudProjects?: CloudProjects
  environments?: Partial<Record<Environment, EnvironmentResources>>
}
export interface Policy {
  id: string
  projectId: string
  version: number
  metric: string
  label: string
  direction: Direction
  mode: ThresholdMode
  threshold: number
  evaluationId: string
  createdAt: number
}
export interface Column {
  name: string
  type: string
  role: 'feature' | 'identifier' | 'timestamp' | 'target' | 'metadata'
}
export interface GcsRef {
  uri: string
  generation: string
  sha256: string
  created_at: string
}
export interface PublishedConfig {
  strategy: 'registered'
  method: 'patient' | 'time' | 'patient_time'
  column: string
  horizon: number
  definition: GcsRef
  windows: Record<string, [string, string]>
  patientSalt: string
  patientShares: number[]
}
export interface PublishedAudit {
  row_key_overlap: number
  shared_patients: Record<string, number>
  shared_prediction_dates: Record<string, number>
  excluded_rows: number
  exclusions: { reason: string; len: number }[]
  counts: Record<
    string,
    {
      rows: number
      patients: number
      positives: number
      first_date: string
      last_date: string
      last_label_date: string
    }
  >
}
export interface Dataset {
  datasetKey?: string
  definitionVersion?: number
  id: string
  projectId: string
  name: string
  version: number
  uri: string
  manifest: string
  manifestGeneration: string
  published?: {
    sourceSnapshot?: GcsRef
    snapshotRef?: GcsRef
    initialPatientRule?: PublishedConfig
    assignmentPending?: string
    registration: GcsRef
    parentManifest?: GcsRef
    features: string[]
    unknownLabels: number
    positiveLabels: number
    targetDefinition: string
  }
  inputList?: BatchInput
  files: { uri: string; generation: string; rows: number; sha256?: string; eventDate?: string }[]
  createdAt: number
  rows: number
  patients: number
  start: string
  end: string
  schema: Column[]
  target: string
  patientColumn: string
  timeColumn: string
  availableThrough: string
  parentId?: string
}
export interface PatientConfig {
  strategy: 'patient'
  column: string
  proportions: [number, number, number]
  seed: number
}
export interface TemporalConfig {
  strategy: 'time'
  column: string
  windows: [[string, string], [string, string], [string, string]]
  gap: number
  horizon: number
  availableThrough: string
}
export type SplitConfig = PatientConfig | TemporalConfig
export interface SplitDefinition {
  id: string
  projectId: string
  name: string
  config: SplitConfig | PublishedConfig
}
export interface PartitionStat {
  name: Partition
  rows: number
  patients: number
}
export interface Assignment {
  id: string
  projectId: string
  datasetId: string
  definitionId: string
  name: string
  version: number
  manifest: string
  generation: string
  stats: PartitionStat[]
  publishedAudit?: PublishedAudit
  createdAt: number
  parentId?: string
}
export interface Membership {
  patientPartitions?: number[]
  windows?: TemporalConfig['windows']
}
export interface Evaluation {
  id: string
  projectId: string
  name: string
  version: number
  datasetId: string
  assignmentId: string
  scoringId: string
  target: string
  horizon: number
  offset: number
  createdAt: number
}
export interface Parameter {
  name: string
  type: 'integer' | 'float' | 'categorical' | 'boolean' | 'fixed'
  min?: number
  max?: number
  step?: number
  log?: boolean
  choices?: (string | number | boolean)[]
  value?: string | number | boolean
  description: string
}
export interface SearchSpace {
  id: string
  projectId: string
  key: string
  version: number
  name: string
  parameters: Parameter[]
  archived: boolean
  source: Source
  createdAt: number
}
export interface TrainingLineage {
  datasetId: string
  assignmentId: string
  scoringId?: string
}
export interface Context extends TrainingLineage {
  scoringId: string
}
export interface Metric {
  metric: string
  value: number
  partition: Partition
  context: Context
  evaluationId?: string
}
export interface Artifacts {
  model_uri: string
  preprocessing_uri?: string
  manifest_uri?: string
  manifest_generation?: string
  input_schema_uri?: string
  output_schema_uri?: string
}
export interface Provenance {
  pipeline_run_ref?: string
  notebook_uri?: string
  code_version_ref?: string
}
export interface Model {
  id: string
  name: string
  projectId: string
  experimentId?: string
  trialId?: string
  /** Pipeline-supplied version for a direct release submission. */
  pipelineVersion?: string
  nominationOrigin?: 'manual' | 'vertex' | 'demo'
  vertexSource?: VertexSource
  family: string
  artifactManifest?: {
    uri: string
    generation: string
    objects: { role: string; uri: string; generation: string }[]
  }
  artifacts: Artifacts
  runtime: { framework: string; environment_uri?: string }
  training?: TrainingLineage
  target?: string
  horizon?: number
  provenance: Provenance
  parameters: Values
  createdAt: number
  archived: boolean
  fixtureMetric?: string
  fixtureScore?: number
  failOnce?: boolean
}
export interface Trial {
  id: string
  experimentId: string
  number: number
  state: TrialState
  params: Values
  metrics: Metric[]
  modelId?: string
  duration: number
  startedAt?: number
  finishedAt?: number
  externalId?: string
  log: string
}
export interface Experiment {
  id: string
  projectId: string
  name: string
  description: string
  source: Source
  state: ExperimentState
  family: string
  template: string
  context: Context
  searchSpaceId: string
  policyId: string
  budget: number
  timeout?: number
  pipelineArgs: Values
  pipelineRef: string
  externalId?: string
  createdAt: number
  finishedAt?: number
  finalized: boolean
  archived: boolean
  winnerId?: string
  rankedTrialIds?: string[]
  sourceId?: string
  nextAt: number
  cadence: number
  fixtureScore: number
}
export interface EvaluationJob {
  id: string
  projectId: string
  modelId: string
  evaluationId: string
  metric: string
  state: 'running' | 'completed' | 'failed' | 'blocked'
  score?: number
  evidenceKind?: EvidenceKind
  measurement?: HeldOutResult
  reason: string
  dueAt: number
  attempts: number
  finishedAt?: number
}
export interface Decision {
  evidence?: { challenger: SelectionEvidence; incumbent: SelectionEvidence | null }
  historical?: boolean
  target?: string
  horizon?: number
  id: string
  revision: number
  projectId: string
  experimentId?: string
  challengerId: string
  previousChampionId: string | null
  championId: string
  challengerScore: number
  previousScore: number | null
  score: number
  evaluationId: string
  policy: Policy
  improvement: number | null
  percentage: number | null
  outcome: 'Champion updated' | 'Champion retained'
  reason: string
  at: number
}
export interface Database {
  mode?: 'live' | 'demo'
  manualRegistration?: boolean
  schema: 1
  projects: Project[]
  policies: Policy[]
  datasets: Dataset[]
  definitions: SplitDefinition[]
  assignments: Assignment[]
  manifests: Record<string, Membership>
  evaluations: Evaluation[]
  spaces: SearchSpace[]
  experiments: Experiment[]
  trials: Trial[]
  models: Model[]
  jobs: EvaluationJob[]
  decisions: Decision[]
  environmentHandoffs?: EnvironmentHandoff[]
}
export const BUCKET = 'gs://demo-model-lifecycle'
export const DAY = 86400000
export const partitions: Partition[] = ['Training', 'Validation', 'Held-out Evaluation']
export const uid = (prefix: string) => prefix + '-' + crypto.randomUUID().slice(0, 12)
export const byId = <T extends { id: string }>(items: T[], id: string): T => {
  const item = items.find((row) => row.id === id)
  if (!item) throw new Error('Record ' + id + ' could not be found.')
  return item
}
export function scoreText(n: number, places = 3) {
  if (!Number.isFinite(n)) return '—'
  const numeric = n.toString()
  if (numeric.includes('e')) return numeric
  return n.toLocaleString('en-US', {
    minimumFractionDigits: places,
    maximumFractionDigits: Math.max(places, (numeric.split('.')[1] || '').length),
  })
}
export function usesErrorScale(metric: string, project: Project) {
  if (['rmse', 'mae', 'mse'].includes(metric)) return true
  if (['roc_auc', 'accuracy', 'r2', 'f1', 'log_loss'].includes(metric)) return false
  return project.kind !== 'Binary classification'
}
export const trialsOf = (db: Database, experimentId: string) =>
  db.trials.filter((t) => t.experimentId === experimentId)
export const activePolicy = (db: Database, p: Project) => byId(db.policies, p.policyId)
export const sameContext = (a?: TrainingLineage, b?: TrainingLineage) =>
  Boolean(
    a &&
      b &&
      a.datasetId === b.datasetId &&
      a.assignmentId === b.assignmentId &&
      a.scoringId === b.scoringId,
  )
export const selectedBy = (db: Database, modelId: string) =>
  db.decisions.findLast((d) => d.championId === modelId && d.outcome === 'Champion updated')
