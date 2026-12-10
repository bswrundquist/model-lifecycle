import { activeBinding, bindingResources } from './bindings'
import { bundledHorizon } from './families'
import topology from '../../infra/environments.json' with { type: 'json' }
import type { CloudProjects, Environment, EnvironmentResources, Project } from './types'

const sharedBuckets = new Set(Object.values(topology.environments).flatMap(Object.values))

function bucketOwner(bucket: string, project: string) {
  const dedicated = /^((?:ml-lifecycle)-(?:dev|qa|prod))-(?:data|artifacts)$/.exec(bucket)
  if (dedicated) {
    if (project && project !== dedicated[1]) throw Error('The bucket ' + bucket + ' belongs to ' + dedicated[1] + '.')
    return dedicated[1]
  }
  if (!sharedBuckets.has(bucket)) return project
  if (project && project !== topology.project_id && project !== topology.project_number)
    throw Error(`The bucket ${bucket} belongs to ${topology.project_id}. Use that project or enter a different bucket.`)
  return topology.project_id
}

export const emptyCloudProjects: CloudProjects = {
  pipelineProjectId: '',
  bucketProjectId: '',
  bucketName: '',
}
function seededWorkspace(p: Project) {
  return Boolean(bundledHorizon(p.id)) || p.id === 'treatment-volume'
}

export function cloudProjectsFor(p: Project): CloudProjects {
  const { pipelineProjectId, bucketProjectId, bucketName } = resourcesFor(p, 'dev')
  return { pipelineProjectId, bucketProjectId, bucketName }
}

function validateProject(value: string, label: string) {
  if (value && !/^(?:[a-z0-9.-]+:)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value))
    throw Error('Enter a GCP project ID or project number for ' + label + '.')
}

function normalizeBucket(value: string, label: string) {
  const name = value
    .trim()
    .replace(/^gs:\/\//, '')
    .replace(/\/$/, '')
  if (name && !/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/.test(name))
    throw Error('Enter the ' + label + ' bucket name or gs://bucket without a folder or file path.')
  return name
}

export function normalizeCloudProjects(input: CloudProjects): CloudProjects {
  const pipelineProjectId = input.pipelineProjectId.trim(),
    bucketProjectId = input.bucketProjectId.trim(),
    bucketName = normalizeBucket(input.bucketName, 'data')
  validateProject(pipelineProjectId, 'Vertex AI Pipelines project')
  validateProject(bucketProjectId, 'Data bucket project')
  return { pipelineProjectId, bucketProjectId: bucketOwner(bucketName, bucketProjectId), bucketName }
}

export const stages = ['dev', 'qa', 'prod'] as const
export const stageName: Record<Environment, string> = { dev: 'Dev', qa: 'QA', prod: 'Prod' }

const blankResources: EnvironmentResources = {
  ...emptyCloudProjects,
  region: '',
  artifactProjectId: '',
  artifactBucket: '',
  bigQueryProjectId: '',
  bigQueryDataset: '',
  bigQueryJobProjectId: '',
}

function legacyExample(stage: Environment): EnvironmentResources {
  return {
    pipelineProjectId: 'example-ml-' + stage,
    region: 'us-central1',
    bucketProjectId: 'example-data-' + stage,
    bucketName: 'example-observations-' + stage,
    artifactProjectId: 'example-models-' + stage,
    artifactBucket: 'example-model-artifacts-' + stage,
    bigQueryProjectId: 'example-analytics-' + stage,
    bigQueryDataset: 'model_results',
    bigQueryJobProjectId: 'example-compute-' + stage,
  }
}

export function sharedResources(stage: Environment): EnvironmentResources {
  const buckets = topology.environments[stage]
  return {
    ...blankResources,
    pipelineProjectId: topology.project_id,
    region: topology.region,
    bucketProjectId: topology.project_id,
    bucketName: buckets.data_bucket,
    artifactProjectId: topology.project_id,
    artifactBucket: buckets.artifact_bucket,
    bigQueryProjectId: topology.project_id,
    bigQueryDataset: topology.bigquery_dataset_base + '_' + stage,
    bigQueryJobProjectId: topology.project_id,
  }
}

export function resourcesFor(p: Project, stage: Environment): EnvironmentResources {
  const saved = p.environments?.[stage]
  if (saved) {
    // Upgrade a previously saved, untouched demo template. Preserve manual edits.
    const legacy = legacyExample(stage)
    const defaults = stage === 'dev' ? [legacy] : [legacy, sharedResources(stage)]
    if (seededWorkspace(p) && defaults.some((base) =>
      (Object.keys(base) as (keyof EnvironmentResources)[]).every((key) => saved[key] === base[key]),
    )) return bindingResources(activeBinding(stage))
    return { ...saved }
  }
  if (stage === 'dev' && p.cloudProjects) {
    const base = seededWorkspace(p) && p.cloudProjects.pipelineProjectId === topology.project_id
      ? sharedResources(stage)
      : blankResources
    return { ...base, ...p.cloudProjects }
  }
  return seededWorkspace(p) || Object.hasOwn(activeBinding('dev').horizons, p.id)
    ? bindingResources(activeBinding(stage)) : { ...blankResources }
}

export function usesExampleResources(p: Project, stage: Environment) {
  const resources = resourcesFor(p, stage)
  const old = legacyExample(stage)
  const identifiers = [
    'pipelineProjectId', 'bucketName', 'artifactBucket', 'bigQueryProjectId', 'bigQueryJobProjectId',
  ] as const
  return identifiers.some((key) => resources[key] === old[key])
}

export function normalizeResources(value: EnvironmentResources): EnvironmentResources {
  const resources = {
    ...normalizeCloudProjects(value),
    region: value.region.trim(),
    artifactProjectId: value.artifactProjectId.trim(),
    artifactBucket: normalizeBucket(value.artifactBucket, 'artifact'),
    bigQueryProjectId: value.bigQueryProjectId.trim(),
    bigQueryDataset: value.bigQueryDataset.trim(),
    bigQueryJobProjectId: value.bigQueryJobProjectId.trim(),
  }
  validateProject(resources.artifactProjectId, 'Artifact bucket project')
  validateProject(resources.bigQueryProjectId, 'BigQuery dataset project')
  validateProject(resources.bigQueryJobProjectId, 'BigQuery job project')
  if (resources.region && !/^[a-z]+(?:-[a-z0-9]+)+$/.test(resources.region))
    throw Error('Enter a Vertex region such as us-central1.')
  if (resources.bigQueryDataset && !/^[a-zA-Z0-9_]{1,1024}$/.test(resources.bigQueryDataset))
    throw Error('Use letters, numbers, or underscores for the BigQuery dataset ID.')
  resources.artifactProjectId = bucketOwner(resources.artifactBucket, resources.artifactProjectId)
  return resources
}

export function saveResources(p: Project, stage: Environment, value: EnvironmentResources) {
  const saved = normalizeResources(value)
  p.environments = { ...p.environments, [stage]: saved }
  if (stage === 'dev') p.cloudProjects = normalizeCloudProjects(saved)
}
