import { receiptPath } from './families'
import { addEvaluation } from './data'
import { setPolicy } from './engine'
import { datasetKey, definitionContract, definitionVersion } from './datasetCatalog'
import { activeBinding } from './bindings'
import { z } from 'zod'
import {
  activePolicy,
  byId,
  partitions,
  type Database,
  type Dataset,
  type Project,
  type PublishedConfig,
  type SplitDefinition,
} from './types'

const methods = ['patient', 'time', 'patient_time'] as const
export const roleKeys = ['training', 'validation', 'held_out_evaluation'] as const
const count = z.number().int().nonnegative()
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const day = z.iso.date()
const ref = z.object({
  uri: z.string().regex(/^gs:\/\/[^/\s]+\/[^\s]+$/),
  generation: z.string().regex(/^[1-9]\d*$/),
  sha256: digest,
  created_at: z.iso.datetime({ offset: true }),
})
const roleCounts = z.object({
  rows: count.positive(),
  patients: count.positive(),
  positives: count,
  first_date: day,
  last_date: day,
  last_label_date: day,
})
const overlaps = z.object({
  training__validation: count,
  training__held_out_evaluation: count,
  validation__held_out_evaluation: count,
})
const receiptSchema = z.object({
  format: z.literal('model-lifecycle-gcs/v1'),
  dataset: ref,
  registration: ref,
  definition: ref,
  snapshot: z.object({
    format: z.literal('model-lifecycle-dataset/v1'),
    project: z.string(),
    root: z.string(),
    dataset_key: z.string().min(1).optional(),
    dataset_name: z.string().trim().min(1).max(100).optional(),
    source_snapshot: ref.optional(),
    dataset_definition_version: z.number().int().positive().optional(),
    parent: ref.nullable(),
    labels_through: day,
    grain: z.tuple([z.literal('patient_id'), z.literal('prediction_date')]),
    target: z.string(),
    target_definition: z.string(),
    prediction_horizon_days: count.positive(),
    features: z.array(z.string()).min(1),
    schema: z.record(z.string(), z.string()),
    profile: z.object({
      rows: count.positive(),
      patients: count.positive(),
      distinct_keys: count,
      start: day,
      end: day,
      days: count.positive(),
      positive_labels: count,
      unknown_labels: count,
    }),
    objects: z.array(ref.extend({ rows: count.positive(), event_date: day })).min(1),
  }),
  policy: z.object({
    schema_version: z.literal(1),
    prediction_horizon_days: count.positive().optional(),
    patient_salt: z.string().min(1),
    training_basis_points: count.positive(),
    validation_basis_points: count.positive(),
    windows: z.record(z.enum(roleKeys), z.tuple([day, day])),
  }),
  assignment_pending: z.string().min(1).optional(),
  assignments: z
    .array(
      z.object({
        method: z.enum(methods),
        id: digest,
        manifest: ref,
        audit: z.object({
          counts: z.record(z.enum(roleKeys), roleCounts),
          row_key_overlap: z.literal(0),
          shared_patients: overlaps,
          shared_prediction_dates: overlaps,
          excluded_rows: count,
          exclusions: z.array(z.object({ reason: z.string(), len: count })),
        }),
      }),
    )
    .max(3),
})
export const methodNames = {
  patient: 'Patient ID',
  time: 'Chronological',
  patient_time: 'Patient ID + time',
} as const
export function strategyName(config: SplitDefinition['config']) {
  return config.strategy === 'registered'
    ? methodNames[config.method]
    : config.strategy === 'patient'
      ? 'Patient ID'
      : 'Time series'
}
export function validateReceipt(raw: unknown, project?: Pick<Project, 'id' | 'target' | 'horizon'>) {
  const parsed = receiptSchema.safeParse(raw)
  if (!parsed.success)
    throw Error('Invalid GCS registration receipt. Check ' + parsed.error.issues[0].path.join('.') + '.')
  const receipt = parsed.data,
    ds = receipt.snapshot,
    stats = ds.profile,
    prefix = ds.root + '/'
  if (receipt.policy.prediction_horizon_days !== undefined &&
    receipt.policy.prediction_horizon_days !== ds.prediction_horizon_days)
    throw Error('The split policy and dataset declare different prediction horizons.')
  if (project && (
    ds.project !== project.id ||
    ds.target !== project.target ||
    ds.prediction_horizon_days !== project.horizon
  ))
    throw Error('Select the model project with the matching ID, target, and prediction horizon.')
  if (
    receipt.dataset.uri !== prefix + 'datasets/' + receipt.dataset.sha256 + '/manifest.json' ||
    receipt.registration.uri !== prefix + 'registrations/' + receipt.registration.sha256 + '.json' ||
    receipt.definition.uri !== prefix + 'definitions/' + receipt.definition.sha256 + '.json'
  )
    throw Error('Object identities must resolve to the published manifests under this dataset root.')
  const dates = ds.objects.map((f) => f.event_date).sort()
  if (
    new Set(dates).size !== stats.days ||
    stats.days !== dates.length ||
    dates[0] !== stats.start ||
    dates.at(-1) !== stats.end ||
    stats.distinct_keys !== stats.rows ||
    ds.objects.reduce((n, f) => n + f.rows, 0) !== stats.rows ||
    stats.patients > stats.rows ||
    stats.unknown_labels + stats.positive_labels > stats.rows ||
    ds.objects.some(
      (f) =>
        f.uri !== prefix + 'model_data/event_date=' + f.event_date + '/part-' + f.sha256 + '.parquet',
    )
  )
    throw Error('Daily objects, row counts, and dataset coverage do not reconcile.')
  const forbidden = new Set([...ds.grain, ds.target, 'label_available_date', 'feature_cutoff_date'])
  if (
    ds.features.some((f) => !(f in ds.schema) || forbidden.has(f)) ||
    ![...forbidden].every((k) => k in ds.schema)
  )
    throw Error('The feature allowlist or required dataset columns are invalid.')
  const assignmentCount = receipt.assignments.length
  if (
    (receipt.assignment_pending ? assignmentCount !== 0 : assignmentCount === 0) ||
    new Set(receipt.assignments.map((a) => a.method)).size !== assignmentCount ||
    new Set(receipt.assignments.map((a) => a.id)).size !== assignmentCount ||
    receipt.policy.training_basis_points + receipt.policy.validation_basis_points >= 10000
  )
    throw Error('Invalid split methods or patient proportions for this snapshot.')
  for (const a of receipt.assignments) {
    const { audit } = a
    if (
      a.manifest.uri !== prefix + 'assignments/' + a.id + '/manifest.json' ||
      roleKeys.reduce((n, r) => n + audit.counts[r].rows, audit.excluded_rows) !== stats.rows ||
      audit.exclusions.reduce((n, x) => n + x.len, 0) !== audit.excluded_rows ||
      audit.excluded_rows < stats.unknown_labels ||
      (a.method !== 'time' && Object.values(audit.shared_patients).some(Boolean)) ||
      (a.method !== 'patient' && Object.values(audit.shared_prediction_dates).some(Boolean))
    )
      throw Error('The ' + methodNames[a.method] + ' assignment failed coverage or separation checks.')
    roleKeys.forEach((role, i) => {
      const row = audit.counts[role],
        window = receipt.policy.windows[role]
      if (
        row.patients > row.rows ||
        row.positives > row.rows ||
        row.first_date > row.last_date ||
        row.last_label_date > ds.labels_through ||
        Date.parse(row.last_date) + ds.prediction_horizon_days * 86400000 !== Date.parse(row.last_label_date) ||
        (a.method !== 'patient' &&
          (row.first_date < window[0] ||
            row.last_date > window[1] ||
            (i > 0 &&
              Date.parse(receipt.policy.windows[roleKeys[i - 1]][1]) + ds.prediction_horizon_days * 86400000 >=
                Date.parse(window[0]))))
      )
        throw Error('Invalid date, label availability, or patient count in ' + role + '.')
    })
  }
  return receipt
}
export function registerReceipt(db: Database, p: Project, raw: unknown) {
  const receipt = validateReceipt(raw, p),
    ds = receipt.snapshot,
    stats = ds.profile
  const id = 'gcs-dataset-' + receipt.dataset.sha256
  let dataset = db.datasets.find((d) => d.id === id)
  if (!dataset) {
    dataset = {
      id,
      projectId: p.id,
      version: 1 + Math.max(0, ...db.datasets.filter((d) => d.projectId === p.id).map((d) => d.version)),
      name: ds.dataset_name ?? 'Patient observations (GCS)',
      datasetKey: ds.dataset_key ?? ds.root + '/model_data/',
      definitionVersion: ds.dataset_definition_version ?? 1,
      uri: ds.root + '/model_data/',
      manifest: receipt.dataset.uri,
      manifestGeneration: receipt.dataset.generation,
      files: ds.objects,
      createdAt: Date.parse(receipt.dataset.created_at),
      rows: stats.rows,
      patients: stats.patients,
      start: stats.start,
      end: stats.end,
      availableThrough: ds.labels_through,
      patientColumn: 'patient_id',
      timeColumn: 'prediction_date',
      target: ds.target,
      schema: Object.entries(ds.schema).map(([name, type]) => ({
        name,
        type,
        role:
          name === ds.target
            ? 'target'
            : name === 'patient_id'
              ? 'identifier'
              : name === 'prediction_date'
                ? 'timestamp'
                : ds.features.includes(name)
                  ? 'feature'
                  : 'metadata',
      })),
      parentId: ds.parent ? 'gcs-dataset-' + ds.parent.sha256 : undefined,
      published: {
        ...(ds.source_snapshot && {
          sourceSnapshot: ds.source_snapshot, snapshotRef: receipt.dataset,
          initialPatientRule: {
            strategy: 'registered', method: 'patient', column: 'patient_id', horizon: p.horizon,
            definition: receipt.definition, windows: receipt.policy.windows, patientSalt: receipt.policy.patient_salt,
            patientShares: [receipt.policy.training_basis_points / 100, receipt.policy.validation_basis_points / 100,
              (10000 - receipt.policy.training_basis_points - receipt.policy.validation_basis_points) / 100],
          } satisfies PublishedConfig,
        }),
        registration: receipt.registration,
        assignmentPending: receipt.assignment_pending,
        parentManifest: ds.parent ?? undefined,
        features: ds.features,
        unknownLabels: stats.unknown_labels,
        positiveLabels: stats.positive_labels,
        targetDefinition: ds.target_definition,
      },
    } satisfies Dataset
    const matching = db.datasets.filter((d) => d.projectId === p.id &&
      datasetKey(d, db.datasets) === dataset!.datasetKey &&
      definitionVersion(d, db.datasets) === dataset!.definitionVersion)
    if (matching.some((d) => definitionContract(d) !== definitionContract(dataset!)))
      throw Error('The dataset definition changed. Publish the new definition version before registering this snapshot.')
    db.datasets.push(dataset)
  } else if (dataset.manifestGeneration !== receipt.dataset.generation || dataset.projectId !== p.id) {
    throw Error('The saved dataset identity conflicts with this receipt.')
  }
  for (const a of receipt.assignments) {
    const assignmentId = 'gcs-split-' + a.id,
      existing = db.assignments.find((s) => s.id === assignmentId)
    if (existing) {
      if (existing.generation !== a.manifest.generation || existing.datasetId !== id)
        throw Error('Conflicting saved assignment identity.')
      continue
    }
    const previous = db.definitions.find((item) => item.projectId === p.id &&
      item.config.strategy === 'registered' && item.config.method === a.method &&
      item.config.definition.uri === receipt.definition.uri &&
      item.config.definition.generation === receipt.definition.generation)
    const def = previous?.id ?? ['gcs-def', p.id, receipt.definition.sha256, receipt.definition.generation, a.method].join('-')
    const name = methodNames[a.method] + ' holdout'
    if (!db.definitions.some((x) => x.id === def)) {
      const { training_basis_points: train, validation_basis_points: val } = receipt.policy
      const config: PublishedConfig = {
        strategy: 'registered',
        method: a.method,
        column: a.method === 'patient' ? 'patient_id' : 'prediction_date',
        horizon: p.horizon,
        definition: receipt.definition,
        windows: receipt.policy.windows,
        patientSalt: receipt.policy.patient_salt,
        patientShares: [train / 100, val / 100, (10000 - train - val) / 100],
      }
      db.definitions.push({ id: def, projectId: p.id, name, config })
    }
    db.assignments.push({
      id: assignmentId,
      projectId: p.id,
      datasetId: id,
      definitionId: def,
      name,
      version:
        1 + Math.max(0, ...db.assignments.filter((x) => x.projectId === p.id).map((x) => x.version)),
      manifest: a.manifest.uri,
      generation: a.manifest.generation,
      createdAt: Date.parse(a.manifest.created_at),
      stats: roleKeys.map((r, i) => ({
        name: partitions[i],
        rows: a.audit.counts[r].rows,
        patients: a.audit.counts[r].patients,
      })),
      publishedAudit: a.audit,
    })
  }
  return dataset
}

export function activatePatientHoldout(db: Database, project: Project, assignmentId: string, reviewedPolicyId: string) {
  const policy = activePolicy(db, project)
  if (policy.id !== reviewedPolicyId) throw Error('The active policy changed. Review the holdout again.')
  const assignment = byId(db.assignments, assignmentId)
  const config = byId(db.definitions, assignment.definitionId).config
  if (assignment.projectId !== project.id || config.strategy !== 'registered' || config.method === 'time'
      || !assignment.publishedAudit || Object.values(assignment.publishedAudit.shared_patients).some(Boolean))
    throw Error('Select an audited assignment with disjoint patient groups for this project.')
  const current = db.evaluations.find((e) => e.id === policy.evaluationId)
  const evaluation = addEvaluation(db, project, assignmentId, current?.scoringId ?? 'scoring-v1')
  const { metric, label, direction, mode, threshold } = policy
  setPolicy(db, project, { metric, label, direction, mode, threshold, evaluationId: evaluation.id })
  return evaluation
}

export async function loadBundledReceipt(projectId = 'hospitalization-30d'): Promise<unknown> {
  const response = await fetch(receiptPath(projectId), { cache: 'no-cache' })
  if (!response.ok)
    throw Error('Could not load the published dataset. Import its registration receipt from GCS.')
  const receipt = await response.json()
  const expected = activeBinding('dev').horizons[projectId]?.receipt
  if (
    !expected ||
    receipt.registration?.uri !== expected.uri ||
    receipt.registration?.sha256 !== expected.sha256 ||
    receipt.registration?.generation !== expected.generation
  )
    throw Error('Published receipt differs from the Dev binding.')
  return receipt
}

