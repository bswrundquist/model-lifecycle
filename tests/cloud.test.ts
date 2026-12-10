import assert from 'node:assert/strict'
import test from 'node:test'
import receipt from '../public/datasets/dev/patient-observations.json'
import { cloudProjectsFor, emptyCloudProjects, normalizeCloudProjects } from '../src/domain/cloud'
import { makeSeed } from '../src/domain/seed'

test('existing workspaces resolve the published bucket and preserve independent project assignments', () => {
  const [hospital, forecast] = makeSeed().projects
  delete hospital.cloudProjects
  const locations = cloudProjectsFor(hospital)
  assert.equal(locations.pipelineProjectId, 'ml-lifecycle-dev')
  assert.equal(locations.bucketProjectId, 'ml-lifecycle-dev')
  assert.equal('gs://' + locations.bucketName, receipt.snapshot.root.split('/').slice(0, 3).join('/'))
  assert.deepEqual(cloudProjectsFor(forecast), locations)
  assert.throws(
    () => normalizeCloudProjects({ ...locations, bucketProjectId: 'different-owner' }),
    /belongs to ml-lifecycle-dev/,
  )
  assert.equal(
    normalizeCloudProjects({ ...locations, bucketProjectId: '' }).bucketProjectId,
    'ml-lifecycle-dev',
  )

  hospital.cloudProjects = normalizeCloudProjects({
    pipelineProjectId: 'training--west',
    bucketProjectId: ' data-prod ',
    bucketName: 'gs://shared-parquet-example/',
  })
  assert.deepEqual(cloudProjectsFor(hospital), {
    pipelineProjectId: 'training--west',
    bucketProjectId: 'data-prod',
    bucketName: 'shared-parquet-example',
  })
  assert.equal(
    normalizeCloudProjects({ ...hospital.cloudProjects, bucketProjectId: '' }).bucketProjectId,
    '',
  )
  hospital.cloudProjects = { ...emptyCloudProjects }
  assert.deepEqual(cloudProjectsFor(hospital), emptyCloudProjects)
})
