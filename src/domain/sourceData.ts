import type { Environment } from './types'

export const feedDescriptions: Record<string, string> = {
  patients: 'Monthly roster, including patients without a visit.',
  encounters: 'One row per visit. Join related feeds by patient_id and encounter_id.',
  diagnoses: 'Diagnosis codes and their position within a visit.',
  labs: 'Lab measurements, results, units, and pending tests.',
  medication_orders: 'Medication orders recorded during a visit.',
}

export interface SourceColumn {
  name: string
  /** Polars type, such as Int32 or Datetime(time_unit='us', time_zone=None). */
  type: string
  /** Plain-language type, such as "whole number" or "date and time". */
  kind?: string
  description?: string
  /** Missing values in the selected month. */
  nulls?: number
  /** A typical value from the selected month: the median of numbers, otherwise the most common value. */
  example?: string | null
}

export interface SourceFile {
  name: string
  months: string[]
  rows: number | null
  patients: number | null
  grain?: string | null
  key?: string[]
  joins?: { table: string; on: string[] }[]
  issues?: string | null
  columns?: SourceColumn[]
}

export interface SourceCatalog {
  months: string[]
  month: string | null
  files: SourceFile[]
  encounterTypes: Record<string, number>
  published: {
    environment: Environment | null
    activeDevInput: boolean
    owner: string
    target: string
    horizon: number
    name: string
    /** True for receipts in the earlier shared project, kept for history. */
    shared?: boolean
    receipt: string
    root: string
    start: string
    end: string
    rows: number
    patients: number | null
    objects: number
    grain: string[]
  }[]
}

export type DriftStatus = 'stable' | 'watch' | 'drift'
/** Overall status: drift for drifted inputs, investigate for volume or quality findings. */
export type MonitoringStatus = DriftStatus | 'investigate'
export type CheckStatus = 'ok' | 'investigate'

export interface FeedMonitoring {
  environment: Environment
  reference: string
  months: string[]
  thresholds: { watchPsi: number; driftPsi: number; qualityRate: number; volumeChange: number }
  signals: {
    key: string
    label: string
    feed: string
    kind: 'numeric' | 'categorical'
    values: { month: string; psi: number; status: DriftStatus; median?: number }[]
  }[]
  volume: {
    month: string
    rows: Record<string, number>
    activePatients: number
    change: Record<string, number | null>
    status: CheckStatus
  }[]
  quality: {
    month: string
    checks: { key: string; label: string; count: number; rows: number; rate: number; status: CheckStatus }[]
  }[]
  summary: {
    month: string
    status: MonitoringStatus
    drifted: string[]
    watch: string[]
    quality: string[]
    volume: CheckStatus
    /**
     * Whether the champion inputs were rebuilt for the latest month: gap when a missing month in its
     * look-back window held it back, short while there is too little history.
     */
    modelInputs?: 'checked' | 'gap' | 'short'
  }
  /** Days of history each champion input looks back over. */
  historyDays?: number
  /** The champion's input features rebuilt from the feeds. Null until a month has a complete look-back window. */
  modelInputs?: ModelInputMonitoring | null
}

export interface ModelInputMonitoring {
  reference: string
  months: string[]
  features: { key: string; label: string; values: { month: string; psi: number; status: DriftStatus; mean: number }[] }[]
  summary: { month: string; status: DriftStatus; drifted: string[]; watch: string[] }
}

let prodReport: Promise<FeedMonitoring | undefined> | undefined
/** The Prod monitoring report, fetched once per page load and shared by every view. */
export function prodMonitoring(): Promise<FeedMonitoring | undefined> {
  prodReport ??= fetch('/api/source-data/monitoring?environment=prod')
    .then((response) =>
      response.ok && response.headers.get('Content-Type')?.includes('application/json') ? response.json() : undefined,
    )
    .catch(() => undefined)
    .then((report?: FeedMonitoring) => {
      if (!report?.summary) prodReport = undefined
      return report?.summary ? report : undefined
    })
  return prodReport
}

/**
 * Champion input features to show: the model's own contract when known, otherwise every monitored input.
 * A model whose features are not monitored gets none, rather than unrelated inputs.
 */
export function championInputs(report: ModelInputMonitoring, features: string[] | undefined) {
  return features?.length ? report.features.filter((f) => features.includes(f.key)) : report.features
}

/** Link from a model project to Prod feed monitoring on its Source Data page. */
export function monitoringUrl(projectId: string): string {
  return '#/' + encodeURIComponent(projectId) + '/source-data?environment=prod&focus=monitoring'
}

/** Link from a model project to its Source Data page. */
export function catalogUrl(projectId: string): string {
  return '#/' + encodeURIComponent(projectId) + '/source-data'
}

export function returnToApp(value: string | null): string {
  const localWorkspace =
    /^\/(?:\?workspace=demo)?#\/(?:projects|families\/[^/?#\s]+(?:\/(?:qa|prod))?|[\w%-]+\/(?:data\/splits|pipelines\/train|overview|verification|pipelines|data|challengers|experiments|models|promotion|environments|decisions|spaces|settings)(?:\/[^/?#\s]+)?)$/
  if (!value) return '/'
  const query = value.indexOf('?', value.indexOf('#') + 1)
  const path = query < 0 ? value : value.slice(0, query)
  return localWorkspace.test(path) ? value : '/'
}
