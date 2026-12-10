import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveBatch } from '../src/domain/batch'
import { defaultSplit, discoverDataset, splitPreview } from '../src/domain/data'
import { makeSeed } from '../src/domain/seed'

const base = 'gs://demo-deliveries/incoming'
const dates = ['2026-10-20', '2026-10-01', '2026-10-08', '2026-10-08']

test('literal date selection expands only the requested days and preserves parent object generations', () => {
  const db = makeSeed(),
    project = db.projects[0]
  const first = discoverDataset(db, project, 'October', { base_uri: base, dates })
  db.datasets.push(first)
  assert.deepEqual(
    first.files.map((f) => f.eventDate),
    ['2026-10-01', '2026-10-08', '2026-10-20'],
  )
  assert.equal(first.files[1].uri, base + '/event_date=2026-10-08/part-00000.parquet')
  const config = defaultSplit(first, { ...project, kind: 'Time series forecasting' })
  assert.equal(config.strategy, 'time')
  if (config.strategy !== 'time') throw Error('Expected time windows')
  assert.deepEqual(
    splitPreview(first, config).stats.map((s) => s.rows),
    first.files.map((f) => f.rows),
  )
  assert.throws(
    () =>
      splitPreview(first, {
        ...config,
        windows: [config.windows[0], ['2026-10-04', '2026-10-05'], config.windows[2]],
      }),
    /no records/,
  )
  const next = discoverDataset(
    db,
    project,
    'Extended',
    { base_uri: base, dates: ['2026-10-20', '2026-11-01'] },
    first.id,
  )
  assert.deepEqual(next.files.slice(0, 3), first.files)
  assert.equal(next.rows, first.rows + next.files[3].rows)
  const replay = discoverDataset(db, project, 'Replay', { base_uri: base, dates }, first.id)
  assert.equal(replay.patients, first.patients)
  assert.deepEqual(replay.files, first.files)
  assert.equal(next.start, first.start)
  assert.equal(next.end, '2026-11-01')
})

test('explicit file paths preserve supplied generations and invalid selections cannot enter a snapshot', () => {
  const db = makeSeed(),
    p = db.projects[0]
  const file = base + '/event_date=2024-02-29/observations.parquet'
  const dataset = discoverDataset(db, p, 'Leap day', { paths: [file + '#87', file + '#87'] })
  assert.deepEqual(dataset.files, [{ uri: file, generation: '87', rows: 1024, eventDate: '2024-02-29' }])
  assert.throws(
    () => discoverDataset(db, p, 'Overlapping inputs', { paths: [file, file + '#87'] }),
    /Overlapping/,
  )
  assert.throws(() => resolveBatch({ base_uri: base, dates: ['2026-02-29'] }), /calendar date/)
  assert.throws(() => resolveBatch({ base_uri: base, dates: [] }), /at least one/)
  assert.throws(() => resolveBatch({ paths: [base + '/*.parquet'] }), /without wildcards/)
})
