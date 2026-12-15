import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyStorage, verifySubmissionIdentity, type google } from '../../server/workbench/google'
import type { Dataset, Settings } from '../../src/corporate'

const settings = {
  project: 'model-execution',
  region: 'us-central1',
  runner: 'run@model-execution.iam.gserviceaccount.com',
  metadataStore: 'projects/model-execution/locations/us-central1/metadataStores/default',
  artifactProject: 'model-archive',
  artifactRoot: 'gs://artifacts/archive',
  pipelineRoot: 'gs://artifacts/jobs',
  configRoot: 'gs://settings/launch',
  configProject: 'model-archive',
  evaluationRoot: 'gs://evaluation/runs',
  evaluationProject: 'metrics-side',
} as Settings
const input = {
  inputManifest: 'gs://source/manifest.json#18446744073709551615',
  dataProject: 'publisher',
} as Dataset

function submission(
  options: { store?: string; access?: number; project?: string; omit?: string } = {},
): typeof google {
  return async (token, url, body) => {
    assert.equal(token, 'submit-identity')
    if (url.endsWith(':testIamPermissions')) {
      const permissions = (body as { permissions: string[] }).permissions
      return Response.json({ permissions: permissions.filter((p) => p !== options.omit) })
    }
    if (url === 'https://cloudresourcemanager.googleapis.com/v3/projects/model-execution')
      return Response.json({ projectId: options.project ?? settings.project, name: 'projects/10001' })
    assert.equal(url, 'https://us-central1-aiplatform.googleapis.com/v1/' + settings.metadataStore)
    return Response.json(
      { name: options.store ?? 'projects/10001/locations/us-central1/metadataStores/default' },
      { status: options.access ?? 200 },
    )
  }
}
test('Vertex metadata preflight verifies only the execution project and its confirmed project number', async () => {
  const result = await verifySubmissionIdentity(settings, 'submit-identity', submission())
  assert.equal(result.metadataStore, 'projects/10001/locations/us-central1/metadataStores/default')
  assert.equal(result.customJobs, true)
  const limited = await verifySubmissionIdentity(
    settings,
    'submit-identity',
    submission({ store: settings.metadataStore, omit: 'aiplatform.customJobs.get' }),
  )
  assert.equal(limited.customJobs, false)
  for (const store of [
    'projects/10002/locations/us-central1/metadataStores/default',
    'projects/10001/locations/us-east1/metadataStores/default',
    'projects/10001/locations/us-central1/metadataStores/other',
  ])
    await assert.rejects(
      verifySubmissionIdentity(settings, 'submit-identity', submission({ store })),
      /outside/,
    )
  await assert.rejects(
    verifySubmissionIdentity(settings, 'submit-identity', submission({ project: 'incorrect' })),
    /project identity/,
  )
})

test('a missing store, unavailable read, missing actAs and missing pipeline permission have distinct remedies', async () => {
  await assert.rejects(
    verifySubmissionIdentity(settings, 'submit-identity', submission({ access: 404 })),
    /not found/,
  )
  await assert.rejects(
    verifySubmissionIdentity(settings, 'submit-identity', submission({ access: 403 })),
    /metadataStores.get/,
  )
  await assert.rejects(
    verifySubmissionIdentity(settings, 'submit-identity', submission({ omit: 'iam.serviceAccounts.actAs' })),
    /cannot act as/,
  )
  await assert.rejects(
    verifySubmissionIdentity(
      settings,
      'submit-identity',
      submission({ omit: 'aiplatform.pipelineJobs.cancel' }),
    ),
    /pipelineJobs.cancel/,
  )
})

test('storage preflight authenticates as evaluator and independently verifies different bucket owners', async () => {
  const projects: Record<string, string> = {
    'model-archive': '10002',
    'metrics-side': '10003',
    publisher: '10004',
  }
  const buckets: Record<string, string> = {
    source: '10004',
    artifacts: '10002',
    settings: '10002',
    evaluation: '10003',
  }
  const visited: string[] = []
  const check: typeof google = async (token, url) => {
    assert.equal(token, 'evaluation-identity')
    const dest = new URL(url)
    const id = dest.pathname.split('/').at(-1)!
    visited.push(id)
    if (dest.hostname === 'cloudresourcemanager.googleapis.com')
      return Response.json({ projectId: id, name: 'projects/' + projects[id] })
    assert.equal(dest.hostname, 'storage.googleapis.com')
    return Response.json({
      location: 'US-CENTRAL1',
      projectNumber: buckets[id],
      versioning: { enabled: id === 'artifacts' },
      iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'enforced' },
    })
  }
  await verifyStorage(settings, input, 'evaluation-identity', check)
  assert.deepEqual(visited.sort(), [...Object.keys(projects), ...Object.keys(buckets)].sort())
  buckets.settings = '10003'
  await assert.rejects(verifyStorage(settings, input, 'evaluation-identity', check), /ownership for settings/)
})
