import registry from '../../infra/stage-bindings.json' with { type: 'json' }
import type { Environment, EnvironmentResources } from './types'
import type { ObjectPin } from './evidence'

export interface HorizonInput {
  target?: string
  horizon?: number
  scoringSpecs?: { centroid: string; probability: string }
  receipt: ObjectPin
  url: string
  input: ObjectPin
  dataset: ObjectPin
  assignment: ObjectPin
}
/** Original hospitalization bindings predate explicit target and horizon fields. */
export function inputContract(project: string, input: HorizonInput | undefined) {
  if (!input) return
  if (input.target && input.horizon !== undefined)
    return { target: input.target, horizon: input.horizon }
  const match = /^hospitalization-(30|60|90)d$/.exec(project)
  if (match && input.target === undefined && input.horizon === undefined)
    return { target: 'hospitalized_' + match[1] + 'd', horizon: Number(match[1]) }
}

export interface StageBinding {
  stage: string
  project: string
  number: string
  region: string
  dataset: string
  jobProject: string
  dataBucket: string
  artifactBucket: string
  runner: string
  evaluator?: string
  root: string
  template: string
  revision: string
  horizons: Record<string, HorizonInput>
}
const bindings: Record<string, StageBinding> = registry.bindings
export function activeBinding(stage: Environment): StageBinding {
  const binding = bindings[registry.active[stage]]
  if (!binding || binding.stage !== stage) throw Error('Invalid write binding for ' + stage)
  return binding
}
export function devBinding(revision: string): StageBinding | undefined {
  return Object.values({ ...bindings, ...registry.archive } as Record<string, StageBinding>)
    .find(b => b.stage === 'dev' && b.revision === revision)
}
/** The bundled receipt (served from public/) that published this assignment, in any Dev binding. */
export function receiptUrlFor(projectId: string, assignmentUri: string): string | undefined {
  return Object.values({ ...registry.archive, ...bindings } as Record<string, StageBinding>)
    .map((b) => b.stage === 'dev' ? b.horizons[projectId] : undefined)
    .find((input) => input?.assignment.uri === assignmentUri)?.url
}
export function bindingForRun(
  run: string,
  revision?: string,
  training?: { projectId: string; datasetId: string; assignmentId: string },
): StageBinding | undefined {
  const match =
    /^projects\/([a-z0-9-]+)\/locations\/([a-z0-9-]+)\/pipelineJobs\/[a-z][a-z0-9-]{0,127}$/.exec(run)
  return match
    ? Object.values({ ...bindings, ...registry.archive } as Record<string, StageBinding>).find(
        (b) =>
          (!revision || b.revision === revision) &&
          b.stage === 'dev' &&
          [b.project, b.number].includes(match[1]) &&
          b.region === match[2] &&
          (!training ||
            (b.horizons[training.projectId] &&
              training.datasetId === 'gcs-dataset-' + b.horizons[training.projectId].dataset.sha256 &&
              training.assignmentId ===
                'gcs-split-' + b.horizons[training.projectId].assignment.uri.split('/').at(-2))),
      )
    : undefined
}
export function bindingResources(b: StageBinding): EnvironmentResources {
  return {
    pipelineProjectId: b.project,
    region: b.region,
    bucketName: b.dataBucket,
    bucketProjectId: b.project,
    artifactProjectId: b.project,
    artifactBucket: b.artifactBucket,
    bigQueryDataset: b.dataset,
    bigQueryProjectId: b.project,
    bigQueryJobProjectId: b.jobProject,
  }
}
export function matchesBinding(resources: EnvironmentResources, b: StageBinding): boolean {
  const expected = bindingResources(b)
  return (Object.keys(expected) as (keyof EnvironmentResources)[]).every(
    (k) => resources[k] === expected[k],
  )
}
