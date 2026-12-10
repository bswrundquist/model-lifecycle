import { eventDate, resolveBatch, type BatchInput } from './batch'
import { BUCKET, DAY, byId, partitions, uid } from './types'
import type {
  Assignment,
  Database,
  Dataset,
  Evaluation,
  Membership,
  PartitionStat,
  Project,
  SplitConfig,
} from './types'

function hash(value: number, seed: number) {
  let n = Math.imul(value + 1, 0x9e3779b1) ^ seed
  n = Math.imul(n ^ (n >>> 16), 0x85ebca6b)
  n = Math.imul(n ^ (n >>> 13), 0xc2b2ae35)
  return (n ^ (n >>> 16)) >>> 0
}
export const gcsLocation = (value: string) => /^gs:\/\/[a-z0-9][a-z0-9._-]+\/[^\s]+$/i.test(value)
export function discoverDataset(
  db: Database,
  p: Project,
  name: string,
  source: string | BatchInput,
  parentId?: string,
): Dataset {
  if (!name.trim()) throw Error('Enter a dataset name.')
  const batch = typeof source !== 'string' ? resolveBatch(source) : undefined
  const uri =
    typeof source === 'string'
      ? source
      : 'base_uri' in source
        ? source.base_uri.trim().replace(/\/+$/, '')
        : batch!.paths[0]
  if (!batch && (!gcsLocation(uri) || !(uri.endsWith('/') || uri.endsWith('.parquet'))))
    throw Error('Enter a GCS folder or Parquet file pattern, such as gs://demo-data/cohort/*.parquet.')
  const parent = parentId ? byId(db.datasets, parentId) : undefined
  if (parent?.published)
    throw Error('Ingest the new GCS batch and import its published manifest to extend this snapshot.')
  if (parent && parent.projectId !== p.id) throw Error('Choose a snapshot from this project.')
  const version =
    1 + Math.max(0, ...db.datasets.filter((d) => d.projectId === p.id).map((d) => d.version))
  const id = uid('dataset'),
    forecast = p.kind === 'Time series forecasting'
  let patients = (parent?.patients ?? (forecast ? 720 : 2400)) + (parent ? 120 : 0)
  let rows = (parent?.rows ?? (forecast ? 19160 : 48600)) + (parent ? 2160 : 0)
  const createdAt = Date.now()
  const prefix = uri.endsWith('/') ? uri : uri.slice(0, uri.lastIndexOf('/') + 1)
  const count = uri.includes('*') || uri.endsWith('/') ? 12 : 1
  let files: Dataset['files'] = batch
    ? []
    : Array.from({ length: count }, (_, i) => ({
        uri: count === 1 ? uri : prefix + 'part-' + String(i).padStart(5, '0') + '.parquet',
        generation: String(createdAt * 1000 + i),
        rows: Math.floor(rows / count) + Number(i < rows % count),
      }))
  let start = parent?.start ?? '2026-01-01'
  let end = parent ? '2026-11-01' : forecast ? '2026-10-31' : '2026-09-30'
  if (batch) {
    const merged = new Map(parent?.files.map((file) => [file.uri, file]))
    const requested = new Set<string>()
    for (const path of batch.paths) {
      const [object, pinned] = (path.endsWith('/') ? path + 'part-00000.parquet' : path).split('#')
      if (requested.has(object)) throw Error('Overlapping inputs resolve to ' + object + '.')
      requested.add(object)
      const original = merged.get(object)
      if (original && (!pinned || original.generation === pinned)) continue
      const partition = eventDate(path)
      merged.set(object, {
        uri: object,
        generation: pinned ?? String(createdAt * 1000 + requested.size),
        rows: 1024,
        ...(partition && { eventDate: partition }),
      })
    }
    files = [...merged.values()]
    rows = files.reduce((sum, file) => sum + file.rows, 0)
    patients = Math.min(
      rows,
      parent && files.length === parent.files.length ? parent.patients : patients,
    )
    const dates = files.flatMap((file) => (file.eventDate ? [file.eventDate] : [])).sort()
    if (dates.length) {
      start = dates.length === files.length ? dates[0] : [start, dates[0]].sort()[0]
      end = dates.length === files.length ? dates.at(-1)! : [end, dates.at(-1)!].sort()[1]
    }
  }
  const requiredLabelDate = new Date(Date.parse(end + 'T00:00:00Z') + p.horizon * DAY)
    .toISOString()
    .slice(0, 10)
  const availableThrough = [parent ? '2026-12-04' : '2026-11-01', requiredLabelDate].sort().at(-1)!
  const timeColumn = forecast ? 'service_date' : 'encounter_date'
  return {
    id,
    projectId: p.id,
    name: name.trim(),
    version,
    uri,
    parentId,
    ...(batch && { inputList: batch.selection }),
    files,
    createdAt,
    rows,
    patients,
    start,
    end,
    availableThrough,
    manifest: BUCKET + '/snapshots/' + id + '/objects.json',
    manifestGeneration: String(createdAt * 1000 + count),
    target: p.target,
    patientColumn: 'patient_id',
    timeColumn,
    schema: [
      { name: 'patient_id', type: 'STRING', role: 'identifier' },
      { name: timeColumn, type: 'DATE', role: 'timestamp' },
      { name: 'prior_visits', type: 'INT64', role: 'feature' },
      { name: 'age_at_visit', type: 'FLOAT64', role: 'feature' },
      { name: 'service_line', type: 'STRING', role: 'feature' },
      { name: p.target, type: forecast ? 'FLOAT64' : 'INT64', role: 'target' },
    ],
  }
}
export function defaultSplit(d: Dataset, p: Project): SplitConfig {
  const firstDay = Date.parse(d.start + 'T00:00:00Z')
  const span = (Date.parse(d.end + 'T00:00:00Z') - firstDay) / DAY
  const dateAt = (offset: number) => new Date(firstDay + offset * DAY).toISOString().slice(0, 10)
  const trainingEnd = Math.floor(span * 0.7),
    validationEnd = Math.floor(span * 0.85)
  if (p.kind === 'Time series forecasting' && d.inputList && d.files.every((f) => f.eventDate)) {
    const dates = [...new Set(d.files.map((f) => f.eventDate!))].sort()
    if (dates.length >= 3) {
      const validation = Math.min(dates.length - 2, Math.max(1, Math.floor(dates.length * 0.7)))
      const held = Math.min(dates.length - 1, Math.max(validation + 1, Math.floor(dates.length * 0.85)))
      return {
        strategy: 'time',
        column: d.timeColumn,
        gap: 0,
        horizon: p.horizon,
        availableThrough: d.availableThrough,
        windows: [
          [dates[0], dates[validation - 1]],
          [dates[validation], dates[held - 1]],
          [dates[held], dates.at(-1)!],
        ],
      }
    }
  }
  return p.kind === 'Time series forecasting'
    ? {
        strategy: 'time',
        column: d.timeColumn,
        windows: [
          [d.start, dateAt(trainingEnd)],
          [dateAt(trainingEnd + 2), dateAt(validationEnd)],
          [dateAt(validationEnd + 2), d.end],
        ],
        gap: 1,
        horizon: p.horizon,
        availableThrough: d.availableThrough,
      }
    : { strategy: 'patient', column: d.patientColumn, proportions: [70, 15, 15], seed: 42 }
}
const dayIndex = (date: string) => Date.parse(date + 'T00:00:00Z') / DAY
export function splitPreview(d: Dataset, config: SplitConfig, previous?: Membership) {
  if (d.published)
    throw Error(
      'Use the audited assignment in the published GCS receipt. New assignments are built from the pinned Parquet files.',
    )
  const stats: PartitionStat[] = partitions.map((name) => ({ name, rows: 0, patients: 0 }))
  const membership: Membership = {}
  const role = config.strategy === 'patient' ? 'identifier' : 'timestamp'
  if (!config.column || !d.schema.some((c) => c.name === config.column && c.role === role))
    throw Error(
      'Choose a registered ' + (role === 'identifier' ? 'patient ID' : 'timestamp') + ' column.',
    )
  const patientSets = [new Set<number>(), new Set<number>(), new Set<number>()]
  const windows = config.strategy === 'time' ? config.windows.map((pair) => pair.map(dayIndex)) : []
  if (config.strategy === 'patient') {
    if (
      config.proportions.some((v) => !Number.isFinite(v) || v <= 0) ||
      Math.abs(config.proportions.reduce((a, b) => a + b, 0) - 100) > 1e-8
    )
      throw Error('Each proportion must be positive and the three proportions must total 100%.')
    if (!Number.isSafeInteger(config.seed) || config.seed < 0)
      throw Error('Use a non-negative integer random seed.')
    const existing = previous?.patientPartitions ?? []
    const ids = Array.from({ length: d.patients - existing.length }, (_, i) => existing.length + i)
    ids.sort((a, b) => hash(a, config.seed) - hash(b, config.seed) || a - b)
    const first = Math.round((ids.length * config.proportions[0]) / 100),
      second = first + Math.round((ids.length * config.proportions[1]) / 100)
    const mapping = existing.slice()
    ids.forEach((id, i) => {
      mapping[id] = i < first ? 0 : i < second ? 1 : 2
    })
    membership.patientPartitions = mapping
  } else {
    if (!Number.isInteger(config.gap) || config.gap < 0)
      throw Error('Gap must be a non-negative whole number of days.')
    if (!Number.isInteger(config.horizon) || config.horizon < 0)
      throw Error('Enter a non-negative prediction horizon.')
    if (!Number.isFinite(dayIndex(config.availableThrough)))
      throw Error('Supply the date through which labels are available.')
    for (const [i, [start, end]] of windows.entries()) {
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end)
        throw Error(partitions[i] + ' needs a valid start and end date in chronological order.')
      if (start < dayIndex(d.start) || end > dayIndex(d.end))
        throw Error(partitions[i] + ' must fit within the dataset date range.')
      if (i && start - windows[i - 1][1] <= config.gap)
        throw Error(
          'Windows must be ordered and non-overlapping, with at least ' +
            config.gap +
            ' empty days between them.',
        )
    }
    if (
      windows[2][1] + config.horizon >
      Math.min(dayIndex(config.availableThrough), dayIndex(d.availableThrough))
    )
      throw Error(
        'Labels are unavailable through the evaluation end plus the prediction horizon. Shorten the held-out window.',
      )
    membership.windows = structuredClone(config.windows)
  }
  const startDay = dayIndex(d.start),
    dayCount = dayIndex(d.end) - startDay + 1
  let fileIndex = 0,
    fileEnd = d.files[0]?.rows ?? 0
  const fileDays = d.inputList
    ? d.files.map((f) => (f.eventDate ? dayIndex(f.eventDate) : undefined))
    : []
  for (let i = 0; i < d.rows; i++) {
    if (fileDays.length && i >= fileEnd && fileIndex + 1 < d.files.length) {
      fileEnd += d.files[++fileIndex].rows
    }
    const patient = i < d.patients ? i : hash(i, 775) % d.patients
    const day = fileDays[fileIndex] ?? startDay + (hash(i, d.version * 17) % dayCount)
    const index =
      membership.patientPartitions?.[patient] ??
      windows.findIndex(([start, end]) => day >= start && day <= end)
    if (index < 0) continue
    patientSets[index].add(patient)
    stats[index].rows++
  }
  stats.forEach((s, i) => {
    s.patients = patientSets[i].size
  })
  if (stats.some((s) => !s.rows))
    throw Error('A partition has no records. Widen its window or increase its proportion.')
  const sharedPatients = [...patientSets[2]].filter(
    (id) => patientSets[0].has(id) || patientSets[1].has(id),
  ).length
  return { membership, stats, sharedPatients }
}
export function saveSplit(
  db: Database,
  datasetId: string,
  name: string,
  config: SplitConfig,
  parentId?: string,
): Assignment {
  if (!name.trim()) throw Error('Enter a split name.')
  const d = byId(db.datasets, datasetId),
    parent = parentId ? byId(db.assignments, parentId) : undefined
  if (
    parent &&
    (parent.projectId !== d.projectId ||
      JSON.stringify(config) !== JSON.stringify(byId(db.definitions, parent.definitionId).config))
  )
    throw Error('Reusing membership requires the original split settings.')
  const { membership, stats } = splitPreview(d, config, parent && db.manifests[parent.manifest])
  const definitionId = parent?.definitionId ?? uid('def')
  if (!parent)
    db.definitions.push({
      id: definitionId,
      projectId: d.projectId,
      name,
      config: structuredClone(config),
    })
  const id = uid('split'),
    version =
      1 + Math.max(0, ...db.assignments.filter((a) => a.projectId === d.projectId).map((a) => a.version))
  const assignment: Assignment = {
    id,
    projectId: d.projectId,
    datasetId,
    definitionId,
    name,
    version,
    manifest: BUCKET + '/splits/' + id + '/membership.parquet',
    generation: String(Date.now() * 1000),
    stats,
    createdAt: Date.now(),
    parentId,
  }
  db.manifests[assignment.manifest] = membership
  db.assignments.push(assignment)
  return assignment
}
export function addEvaluation(
  db: Database,
  p: Project,
  assignmentId: string,
  scoringId: string,
  name?: string,
): Evaluation {
  const a = byId(db.assignments, assignmentId),
    d = byId(db.datasets, a.datasetId)
  if (a.projectId !== p.id || !scoringId.trim())
    throw Error('Select a project split and supply a scoring version.')
  const existing = db.evaluations.find(
    (ev) =>
      ev.projectId === p.id &&
      ev.datasetId === d.id &&
      ev.assignmentId === a.id &&
      ev.scoringId === scoringId.trim() &&
      ev.target === d.target &&
      ev.horizon === p.horizon,
  )
  if (existing) return existing
  const version =
    1 + Math.max(0, ...db.evaluations.filter((e) => e.projectId === p.id).map((e) => e.version))
  const evalVersion: Evaluation = {
    id: uid('eval'),
    projectId: p.id,
    name: name?.trim() || 'Held-out evaluation',
    version,
    datasetId: d.id,
    assignmentId,
    scoringId: scoringId.trim(),
    target: d.target,
    horizon: p.horizon,
    createdAt: Date.now(),
    offset: version === 1 ? 0 : p.kind === 'Time series forecasting' ? 0.1 : 0.006,
  }
  db.evaluations.push(evalVersion)
  return evalVersion
}
export function compatibility(db: Database, modelId: string, evalId: string): string {
  const m = byId(db.models, modelId),
    ev = byId(db.evaluations, evalId)
  if (
    !m.artifacts.manifest_uri ||
    !m.artifacts.manifest_generation ||
    !m.artifacts.preprocessing_uri ||
    !m.artifacts.input_schema_uri ||
    !m.artifacts.output_schema_uri ||
    !m.runtime.environment_uri
  )
    return 'Artifact provenance is incomplete. Report the versioned manifest, preprocessor, schemas, and runtime metadata.'
  const train = db.assignments.find((a) => a.id === m.training?.assignmentId),
    held = byId(db.assignments, ev.assignmentId)
  if (!train || train.datasetId !== m.training?.datasetId || train.projectId !== ev.projectId)
    return 'Training provenance is unavailable. Register the original dataset and supply its saved split assignment.'
  const source = byId(db.datasets, train.datasetId),
    target = byId(db.datasets, held.datasetId)
  if (m.target !== ev.target || m.horizon !== ev.horizon || source.target !== target.target)
    return 'The target or prediction horizon differs. Select a compatible evaluation version.'
  if (
    !source.schema
      .filter((c) => c.role === 'feature')
      .every((c) => target.schema.some((other) => other.name === c.name && other.type === c.type))
  )
    return 'The evaluation input schema is incompatible with the training schema.'
  const s = byId(db.definitions, train.definitionId).config,
    e = byId(db.definitions, held.definitionId).config
  if (s.strategy === 'registered' || e.strategy === 'registered') {
    if (
      s.strategy !== 'registered' ||
      e.strategy !== 'registered' ||
      train.id !== held.id ||
      !held.publishedAudit
    )
      return 'These assignments have different membership. Use the training snapshot’s published assignment or verify cross-version membership before comparison.'
    if (held.publishedAudit.counts.held_out_evaluation.last_label_date > target.availableThrough)
      return 'The outcome watermark does not cover the scored held-out rows.'
    return ''
  }
  if (s.strategy !== e.strategy || s.column !== e.column)
    return 'Holdout rules cannot be verified across these split strategies or columns. Select a matching evaluation split.'
  if (s.strategy === 'patient' && e.strategy === 'patient') {
    const original = db.manifests[train.manifest]?.patientPartitions,
      evaluation = db.manifests[held.manifest]?.patientPartitions
    if (!original || !evaluation) return 'The patient membership manifest is unavailable.'
    if (
      evaluation.some(
        (partition, id) => partition === 2 && original[id] !== undefined && original[id] !== 2,
      )
    )
      return 'Held-out IDs overlap the original training or validation IDs. Reuse the original membership when extending the snapshot.'
    if (dayIndex(target.end) + ev.horizon > dayIndex(target.availableThrough))
      return 'The held-out snapshot lacks labels for the full prediction horizon.'
  }
  if (s.strategy === 'time' && e.strategy === 'time') {
    if (e.windows[2][0] <= s.windows[1][1] || e.horizon !== ev.horizon || s.horizon !== m.horizon)
      return 'The held-out period overlaps model development or uses a different prediction horizon.'
    if (dayIndex(e.windows[2][1]) + ev.horizon > dayIndex(e.availableThrough))
      return 'Labels do not cover the evaluation period plus the prediction horizon.'
  }
  return ''
}
