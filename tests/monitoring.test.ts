import test from 'node:test'
import assert from 'node:assert/strict'
import { championInputs, type ModelInputMonitoring } from '../src/domain/sourceData'
import { modelInputStatus } from '../src/domain/modelMonitoring'

const report: ModelInputMonitoring = {
  reference: '2026-02',
  months: ['2026-02'],
  features: ['age_years', 'ed_visits_30d', 'admissions_90d'].map((key) => ({
    key,
    label: key,
    values: [{ month: '2026-02', psi: 0, status: 'stable', mean: 1 }],
  })),
  summary: { month: '2026-02', status: 'stable', drifted: [], watch: [] },
}

test('champion inputs follow the model feature contract and fall back to every monitored input', () => {
  assert.deepEqual(championInputs(report, ['ed_visits_30d', 'age_years']).map((f) => f.key), ['age_years', 'ed_visits_30d'])
  assert.equal(championInputs(report, undefined).length, 3)
  assert.equal(championInputs(report, []).length, 3)
  // A model whose features are not monitored shows none rather than unrelated inputs.
  assert.equal(championInputs(report, ['lab_sodium']).length, 0)
})

test('model input status is judged only on the features the model uses, including watch', () => {
  const states: Record<string, 'stable' | 'watch' | 'drift'> = { age_years: 'stable', ed_visits_30d: 'watch', admissions_90d: 'drift' }
  const shifted: ModelInputMonitoring = {
    ...report,
    features: report.features.map((f) => ({ ...f, values: [{ ...f.values[0], status: states[f.key] }] })),
  }
  assert.equal(modelInputStatus(shifted, undefined).status, 'drift')
  const own = modelInputStatus(shifted, ['age_years', 'ed_visits_30d'])
  assert.equal(own.status, 'watch')
  assert.deepEqual(own.drifted, [])
  assert.deepEqual(own.watch, ['ed_visits_30d'])
  assert.equal(modelInputStatus(shifted, ['age_years']).status, 'stable')
})

test('input findings from an earlier month are marked stale against the latest feed month', () => {
  const month = report.summary.month
  assert.equal(modelInputStatus(report, undefined, month).stale, false)
  assert.equal(modelInputStatus(report, undefined).stale, false)
  const later = modelInputStatus(report, undefined, '2099-01')
  assert.equal(later.stale, true)
  assert.equal(later.month, month)
})
