// Wire contract shared by the workbench UI, API and coordinator.
export type Task = 'binary' | 'multiclass' | 'regression'
export type Role = 'viewer' | 'contributor' | 'approver' | 'administrator'
export type Gate = 'training' | 'acceptance' | 'handoff'
export type Json = Record<string, unknown>
export interface RecordBase {
  id: string
  revision: number
}
export interface Model extends RecordBase {
  name: string
  family?: string
  task: Task
  target: string
  horizon?: number
  population?: string
  owner: string
  purpose: string
}
export interface Rule {
  metric: string
  direction: 'maximize' | 'minimize'
  quality: number
}
export interface Policy extends Rule {
  margin: number
  relative: boolean
  guardrails: Rule[]
  minRows: number
  requireCard: boolean
  approvals: Gate[]
  approverRole: Role
  separateDuties: boolean
}
export interface Settings {
  project: string
  region: string
  runner: string
  evaluator: string
  submitter: string
  metadataStore: string
  artifactProject: string
  pipelineProject?: string
  configProject?: string
  evaluationProject?: string
  artifactRoot: string
  pipelineRoot: string
  configRoot: string
  evaluationRoot: string
  network?: string
  encryptionKey?: string
  costCenter: string
  budget: number
  cpu: number
  memory: number
  concurrency: number
  timeoutSeconds: number
  retries: number
  featureSet: 'all' | 'partial' | 'weak'
  operatingRule?: import('./operatingRules').OperatingRule
}
export interface Profile extends RecordBase {
  name: string
  settings: Partial<Settings>
  destinations: string[]
}
export interface Binding extends RecordBase {
  model: string
  environment: string
  profile: string
  settings: Partial<Settings>
  dataset: string
  pipeline: string
  policy: Policy
  allowOverrides: (keyof Overrides)[]
}
export interface Dataset extends RecordBase {
  model: string
  environment: string
  task: Task
  target: string
  inputManifest: string
  manifestSha256: string
  fingerprint: string
  rows: number
  owner: string
  sensitivity: string
  split: string
  features: string[]
  contractVersion: string
  dataProject: string
  sourceBigQuery?: { project: string; dataset: string; location: string }
}
export interface Pipeline extends RecordBase {
  name: string
  adapter: 'healthpipe-v1' | 'legacy-v1'
  entryPoint: string
  task: Task
  split: string
  repository: string
  commit: string
  ref?: string
  secretRef?: string
  templateUri?: string
  templateSha256?: string
  trainImage?: string
  renderImage?: string
  qualified?: boolean
}
export interface Configuration {
  models: Model[]
  profiles: Profile[]
  bindings: Binding[]
  datasets: Dataset[]
  pipelines: Pipeline[]
}
export type Overrides = Pick<Settings, 'budget' | 'featureSet' | 'timeoutSeconds' | 'operatingRule'>
export interface RequestSpec {
  model: string
  environment: string
  pipeline?: string
  dataset?: string
  sourceRunId?: string
  retryOf?: string
  overrides?: Partial<Overrides>
}
export interface Check {
  name: string
  status: 'verified' | 'failed' | 'not checked'
  detail: string
}
export interface Catalog {
  project: string
  dataset: string
  location: string
  queryProject: string
}
export interface SourceSelection {
  runId: string
  environment: string
  operationId: string
  modelVersion: string
  championRevision: number
  recipeCommit: string
  decisionHash: string
  configurationHash: string
  acceptedAt: string
}
export interface Resolved {
  sourceLineage?: SourceSelection[]
  model: Model
  profile: Profile
  binding: Binding
  pipeline: Pipeline
  dataset: Dataset
  settings: Settings
  origins: Record<string, string>
  catalog: Catalog
  template: Json
  config: Json
  configUri: string
  configSha256: string
  archiveUri: string
  split: Json
  basis: Json
  hash: string
  job: string
  labels: Record<string, string>
}
export interface RuntimeHistory {
  recordsChecked: number
  samples: { runId: string; finishedAt: string; durationMs: number }[]
  medianMs: number
  suggestedTimeoutSeconds?: number
}
export interface Review {
  request: RequestSpec
  resolved?: Resolved
  checks: Check[]
  ready: boolean
  runId: string
  recommendation?: string
  runtimeHistory?: RuntimeHistory
}
export interface Artifact {
  kind: string
  path: string
  uri: string
  generation: string
  sha256: string
  size: number
  contentType: string
}
export type Metrics = Record<string, number | null>
export interface Receipt extends Json {
  runId: string
  operationId: string
  model: string
  environment: string
  job: string
  configSha256: string
  archiveUri: string
  template: Json
  metrics: Metrics
  internal: Metrics
  internalName: string
  dummy?: Metrics
  basis: Json & { id: string; rows: number; patients: number; positives?: number }
  selectedModel: Json & { id: string; family: string }
  artifacts: Artifact[]
  card?: Artifact | null
  finishedAt: string
  startedAt: string
}
export interface Comparison {
  kind: 'champion' | 'previous' | 'internal' | 'dummy'
  baselineId?: string
  date?: string
  candidate: number | null
  baseline: number | null
  rawDelta: number | null
  improvement: number | null
  relative: number | null
  outcome: string
  reason: string
  comparable: boolean
  basisId: string
  reevaluated?: boolean
}
export interface Decision {
  comparisons: Comparison[]
  incumbentRevision: number
  policy: Policy
  eligible: boolean
  reasons: string[]
  hash: string
  bindingRevision: number
}
export interface Approval {
  gate: Gate
  actor: string
  role: Role
  reason: string
  at: string
  approved: boolean
  context: string
}
export interface Champion {
  id: string
  model: string
  environment: string
  runId: string
  revision: number
  at: string
  actor: string
}
export interface ExecutionStep {
  role: 'trainer' | 'renderer' | 'publisher'
  task: string
  state: string
  startedAt?: string
  finishedAt?: string
  customJob?: string
  computeState?: string
}
export interface Run {
  id: string
  operationId: string
  attempt: number
  actor: string
  model: string
  environment: string
  request: RequestSpec
  resolved: Resolved
  checks?: Check[]
  recommendation?: string
  runtimeHistory?: RuntimeHistory
  execution:
    | 'approval pending'
    | 'rejected'
    | 'queued'
    | 'running'
    | 'cancel requested'
    | 'cancelled'
    | 'failed'
    | 'succeeded'
  ingestion: 'waiting' | 'pending' | 'verified' | 'failed'
  evaluation: 'waiting' | 'blocked' | 'eligible' | 'ineligible'
  card: 'waiting' | 'verified' | 'missing' | 'denied' | 'altered' | 'oversized' | 'malformed'
  createdAt: string
  observedAt: string
  startedAt?: string
  finishedAt?: string
  error?: string
  jobUrl?: string
  jobState?: string
  steps?: ExecutionStep[]
  timeline: { at: string; message: string }[]
  receipt?: Receipt
  decision?: Decision
  approvals: Approval[]
  selectionDecision?: Decision
  accepted?: Champion
  handoff?: Json
  pendingGate?: Gate
  repair?: Artifact
  priorRepairs?: Artifact[]
  repairStatus?: 'queued' | 'failed' | 'ready'
  repairError?: string
}
export interface State extends Configuration {
  monthlyReports?: import('./monthlyReports').MonthlyRef[]
  mode: 'local' | 'cloud'
  actor: string
  roles: { model: string; environment: string; role: Role }[]
  catalog: Catalog
  sync: { pending: number; quarantined: number }
  runs: Run[]
  champions: Champion[]
  defaults: Partial<Settings>
}
export type DashboardSnapshot = State & { cursor: string; partial?: false }
export type DashboardResponse = DashboardSnapshot | (Pick<State, 'runs' | 'champions' | 'pipelines' | 'sync'> & {
  partial: true
  cursor: string
})
export interface Command {
  action:
    | 'launch'
    | 'retry'
    | 'refresh'
    | 'cancel'
    | 'approve'
    | 'reject'
    | 'accept'
    | 'handoff'
    | 'repair'
    | 'reconcile'
  key: string
  runId: string
  request?: RequestSpec
  hash?: string
  reason?: string
  gate?: Gate
  expectedRevision?: number
}
export interface Preview {
  hash: string
  changes: string[]
  unresolved: string[]
  affected: string[]
}
export interface Discovery {
  commit: string
  entries: string[]
}
