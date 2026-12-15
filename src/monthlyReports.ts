// The publisher returns aggregate fields and file pins only. Names are
// controlled here so the payload cannot include labels or free-form text.
export const tableLabels = {
  patients: 'Patient roster',
  encounters: 'Encounters',
  diagnoses: 'Diagnoses',
  labs: 'Lab results',
  medication_orders: 'Medication orders',
}
export const signalLabels = {
  age_years: 'Patient age',
  chronic_conditions: 'Chronic conditions',
  preferred_language: 'Preferred language',
  encounter_type: 'Encounter mix',
  encounters_per_patient: 'Visits per active patient',
  facility_id: 'Facility mix',
  sodium: 'Sodium results',
  hemoglobin: 'Hemoglobin results',
  lab_coverage: 'Visits with labs',
  diagnosis_code: 'Diagnosis code mix',
  medication: 'Medication mix',
}
export const checkLabels = {
  missing_facility: 'Encounters without a facility',
  duplicate_lab_keys: 'Duplicate lab rows',
  missing_final_result: 'Final labs without a result',
  negative_result: 'Negative lab values',
  orphan_encounters: 'Encounters missing from the roster',
}
export const visitLabels = { outpatient: 'Outpatient', emergency: 'Emergency', inpatient: 'Inpatient' }
export const keysOf = <T extends object>(value: T) => Object.keys(value) as Array<keyof T>
export interface MonthlyRef {
  id: string
  environment: string
  model: string
  uri: string
  sha256: string
  dataProject: string
}
export type MonthlyFile = { rows: number; size: number; sha256: string; generation: string }
export interface Delivery {
  month: string
  activePatients: number
  files: Record<keyof typeof tableLabels, MonthlyFile>
  checks: Record<keyof typeof checkLabels, { count: number; rows: number }>
  psi: Record<keyof typeof signalLabels, number>
  visits: Record<keyof typeof visitLabels, number>
}
export interface MonthlyReport {
  schemaVersion: 1
  environment: 'dev'
  kind: 'monthly-encounters'
  sensitivity: 'synthetic'
  reference: string
  publisher: 'Synthetic test publisher'
  limits: { watch: number; drift: number; volume: number; quality: number }
  months: Delivery[]
}
export function fileUri(ref: MonthlyRef, delivery: Delivery, table: keyof typeof tableLabels) {
  return (
    ref.uri.slice(0, ref.uri.lastIndexOf('/')) +
    '/month=' +
    delivery.month +
    '/' +
    table +
    '.parquet#' +
    delivery.files[table].generation
  )
}
export function monthLabel(month: string) {
  return new Date(month + '-01T00:00:00Z').toLocaleString('en-US', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  })
}
export function changeFromPrevious(current: number, previous?: number) {
  return previous === undefined || previous === 0 ? null : (current - previous) / previous
}
export function signalState(value: number, limits: MonthlyReport['limits']) {
  return value >= limits.drift ? 'Drift' : value >= limits.watch ? 'Watch' : 'Stable'
}
