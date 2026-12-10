import test from 'node:test'
import assert from 'node:assert/strict'
import receipt from '../public/datasets/patient-observations.json'
import { activatePatientHoldout, registerReceipt, validateReceipt } from '../src/domain/published'
import { makeFreshWorkspace, makeSeed } from '../src/domain/seed'
import { addEvaluation, compatibility, discoverDataset, splitPreview } from '../src/domain/data'

test('a publication may deliver a single audited method and must identify every assignment uniquely', () => {
  const patientTime = receipt.assignments.find(a => a.method === 'patient_time')!
  const parsed = validateReceipt({ ...receipt, assignments: [patientTime] })
  assert.equal(parsed.assignments[0].method, 'patient_time')
  assert.throws(() => validateReceipt({ ...receipt, assignments: [] }), /Invalid split/)
  assert.throws(() => validateReceipt({ ...receipt, assignments: [patientTime, patientTime] }), /Invalid split/)
})

test('GCS registration preserves published identities, counts and policy without duplicate records', () => {
  const db = makeSeed(),
    p = db.projects[0],
    before = p.policyId
  const ds = registerReceipt(db, p, receipt),
    again = registerReceipt(db, p, receipt)
  assert.equal(ds.id, again.id)
  assert.equal(ds.rows, 50112)
  assert.equal(ds.manifestGeneration, receipt.dataset.generation)
  assert.equal(db.datasets.filter((d) => d.id === ds.id).length, 1)
  const assignments = db.assignments.filter((a) => a.datasetId === ds.id)
  assert.equal(assignments.length, 3)
  assert.deepEqual(
    assignments.find((a) => a.name === 'Patient ID + time holdout')!.stats.map((s) => s.rows),
    [11428, 1222, 1340],
  )
  assert.equal(p.policyId, before)
  assert.throws(() => discoverDataset(db, p, 'Clone', ds.uri, ds.id), /new GCS batch/)
  assert.throws(
    () =>
      splitPreview(ds, {
        strategy: 'patient',
        column: 'patient_id',
        proportions: [70, 15, 15],
        seed: 42,
      }),
    /pinned Parquet/,
  )
  const ev = addEvaluation(db, p, assignments[2].id, 'gcs-scoring-v1')
  assert.ok(compatibility(db, p.championId!, ev.id))
})
test('registration rejects mismatched context, invalid separation and inconsistent object totals', () => {
  const db = makeSeed(),
    p = db.projects[0]
  assert.throws(() => validateReceipt(receipt, db.projects[1]), /matching ID/)
  assert.throws(() => validateReceipt({
    ...receipt, policy: { ...receipt.policy, prediction_horizon_days: 7 },
  }, p), /different prediction horizons/)
  const leaky = structuredClone(receipt)
  leaky.assignments[2].audit.shared_patients.training__held_out_evaluation = 1
  assert.throws(() => validateReceipt(leaky, p), /separation/)
  const bad = structuredClone(receipt)
  bad.snapshot.objects[0].rows++
  assert.throws(() => validateReceipt(bad, p), /reconcile/)
})

test('corrections share a definition while changed semantics require a new version', () => {
  const db = makeSeed(), project = db.projects[0]
  const baseline = registerReceipt(db, project, receipt)
  const next = structuredClone(receipt)
  next.dataset.sha256 = '1'.repeat(64)
  next.dataset.uri = next.dataset.uri.replace(receipt.dataset.sha256, next.dataset.sha256)
  next.snapshot.parent = receipt.dataset
  for (const [i, assignment] of next.assignments.entries()) {
    assignment.id = String(i + 2).repeat(64)
    assignment.manifest.uri = next.snapshot.root + '/assignments/' + assignment.id + '/manifest.json'
  }
  next.snapshot.target_definition += ' Revised target meaning.'
  assert.throws(() => registerReceipt(db, project, next), /definition changed/)
  const revised = registerReceipt(db, project, { ...next, snapshot: {
    ...next.snapshot, dataset_definition_version: 2,
  } })
  assert.equal(revised.datasetKey, baseline.datasetKey)
  assert.equal(revised.definitionVersion, 2)
  assert.equal(baseline.definitionVersion, 1)
  assert.notEqual(revised.id, baseline.id)
})

test('upgrading an existing hospitalization workspace retains the original champion and isolates each horizon', async () => {
  const { ensureHospitalFamily } = await import('../src/domain/seed')
  const db = makeSeed()
  db.projects = db.projects.filter(p => !['hospitalization-60d', 'hospitalization-90d'].includes(p.id))
  const ids = new Set(db.projects.map(p => p.id))
  db.policies = db.policies.filter(policy => ids.has(policy.projectId))
  const original = db.projects[0]
  delete original.family
  delete original.outcome
  const champion = original.championId, policyId = original.policyId
  const history = structuredClone(db.decisions)
  assert.ok(ensureHospitalFamily(db))
  assert.equal(ensureHospitalFamily(db), false)
  assert.equal(original.championId, champion)
  assert.equal(original.policyId, policyId)
  assert.deepEqual(db.decisions, history)
  for (const horizon of [60, 90]) {
    const sibling = db.projects.find(p => p.id === 'hospitalization-' + horizon + 'd')!
    assert.equal(sibling.championId, null)
    assert.equal(sibling.target, 'hospitalized_' + horizon + 'd')
    assert.notEqual(sibling.policyId, original.policyId)
    assert.throws(() => registerReceipt(db, sibling, receipt), /matching ID/)
  }
})

test('registering the first published snapshot offers audited splits without activating a holdout', () => {
  const db = makeFreshWorkspace()
  const project = db.projects.find((p) => p.id === receipt.snapshot.project)!
  const original = project.policyId
  const snapshot = registerReceipt(db, project, receipt)
  assert.equal(project.policyId, original)
  assert.equal(db.evaluations.filter((e) => e.projectId === project.id).length, 0)
  assert.equal(db.assignments.filter((a) => a.datasetId === snapshot.id).length, 3)
})

test('holdout activation pins the reviewed patient assignment and protects against stale choices', () => {
  const db = makeFreshWorkspace()
  const project = db.projects.find((p) => p.id === receipt.snapshot.project)!
  registerReceipt(db, project, receipt)
  const split = (method: string) => 'gcs-split-' + receipt.assignments.find((a) => a.method === method)!.id
  const old = project.policyId
  assert.throws(() => activatePatientHoldout(db, project, split('time'), old), /disjoint patient/)
  const first = activatePatientHoldout(db, project, split('patient_time'), old)
  assert.throws(() => activatePatientHoldout(db, project, split('patient'), old), /policy changed/)
  const next = activatePatientHoldout(db, project, split('patient'), project.policyId)
  assert.notEqual(next.id, first.id)
  assert.equal(activatePatientHoldout(db, project, split('patient'), project.policyId).id, next.id)
  assert.equal(first.assignmentId, split('patient_time'))
})
