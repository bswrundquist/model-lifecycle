import type { Run, Json, ExecutionStep } from '../../src/corporate'
import type { Transaction } from '../catalog'
import type { Observation } from './local'
import { ensure, Problem, digest, type Context } from './core'
import { access, google } from './google'
import { invoke } from './process'
import { workerRequest } from './preflight'

interface Staged {
  templateSpec: Json
  parameters: Json
  configUri: string
}
interface VertexTask {
  taskName: string
  state: string
  startTime?: string
  endTime?: string
  executorDetail?: { containerDetail?: { mainJob?: string } }
  outputs?: Record<string, { artifacts?: { uri: string; metadata?: Json }[] }>
}
interface Job {
  name: string
  state: string
  error?: { code?: number; message?: string }
  serviceAccount: string
  network?: string
  encryptionSpec?: { kmsKeyName: string }
  labels: Record<string, string>
  runtimeConfig: Json
  pipelineSpec: Json
  jobDetail?: { taskDetails?: VertexTask[] }
}

// Job messages may contain object names, data values or credentials. Classify
// known operational faults and keep the provider's raw diagnostics in Vertex.
export function vertexFailure(error: Job['error'], jobState: string): string {
  const detail = error?.message ?? ''
  if (jobState === 'PIPELINE_STATE_CANCELLED') return 'Vertex confirmed cancellation.'
  if (/artifact registry/i.test(detail) && /permission|access denied/i.test(detail)) {
    return 'Vertex could not read a pipeline image. Check Artifact Registry Reader on the image repository for the execution project’s Vertex platform and custom code service agents. Allow IAM changes to take effect before retrying.'
  }
  if (error?.code === 8 || /quota exceeded|resource exhausted/i.test(detail))
    return 'Vertex reported a resource or quota limit. Check the execution project and region in the job before retrying.'
  if (error?.code === 7 || /permission denied|does not have permission/i.test(detail))
    return 'Vertex reported a permission error. Check the job’s runtime identity, artifact access and network configuration before retrying.'
  if (error?.code === 4) return 'Vertex reported a deadline exceeded. Check which task timed out before reviewing a new attempt.'
  if (error?.code === 3) return 'Vertex rejected a job setting. Review the pipeline, resource limits and runtime identity in the job.'
  return 'Vertex reported ' + jobState + '. Inspect the job before retrying.'
}
interface Submission {
  job: string
  fingerprint: string
  configUri: string
  specHash: string
  runtimeConfig: Json
  labels: Record<string, string>
}
export function payload(r: Run, stage: Staged) {
  const p = r.resolved,
    s = p.settings
  const runtimeConfig = {
    gcsOutputDirectory:
      p.pipeline.adapter === 'legacy-v1'
        ? p.archiveUri
        : s.pipelineRoot + '/' + r.model + '/' + r.environment + '/' + r.id,
    parameterValues: stage.parameters,
  }
  const specHash = digest(stage.templateSpec)
  const fingerprint = digest({ job: p.job, config: p.hash, runtimeConfig, specHash })
  const labels = { ...p.labels, fingerprint: fingerprint.slice(0, 63) }
  const submission: Submission = {
    job: p.job,
    fingerprint,
    configUri: stage.configUri,
    specHash,
    runtimeConfig,
    labels,
  }
  return {
    submission,
    body: {
      displayName: r.id,
      pipelineSpec: stage.templateSpec,
      runtimeConfig,
      labels,
      serviceAccount: s.runner,
      network: s.network,
      encryptionSpec: s.encryptionKey ? { kmsKeyName: s.encryptionKey } : undefined,
    },
  }
}
export function inspect(r: Run, submitted: Submission, j: Job): Observation {
  const v = r.resolved,
    s = v.settings
  const { deploymentConfig, ...spec } = j.pipelineSpec
  if (deploymentConfig)
    ensure(
      digest(deploymentConfig) ===
        digest({
          '@type': 'type.googleapis.com/ml_pipelines.PipelineDeploymentConfig',
          ...(spec.deploymentSpec as Json),
        }),
      'Returned deployment configuration differs.',
      409,
    )
  const expectedName = j.name.replace(/^projects\/\d+\//, 'projects/' + s.project + '/')
  ensure(
    expectedName === submitted.job &&
      submitted.job === v.job &&
      j.serviceAccount === s.runner &&
      j.network === s.network &&
      j.encryptionSpec?.kmsKeyName === s.encryptionKey &&
      Object.entries(submitted.labels).every(([k, val]) => j.labels?.[k] === val) &&
      digest(j.runtimeConfig.parameterValues) === digest(submitted.runtimeConfig.parameterValues) &&
      j.runtimeConfig.gcsOutputDirectory === submitted.runtimeConfig.gcsOutputDirectory &&
      digest(spec) === submitted.specHash,
    'Vertex job identity or request fingerprint conflict. Quarantine this operation.',
    409,
  )
  const jobState = j.state
  if (!['PIPELINE_STATE_SUCCEEDED', 'PIPELINE_STATE_FAILED', 'PIPELINE_STATE_CANCELLED'].includes(jobState))
    return { state: 'running', jobState }
  const tasks = j.jobDetail?.taskDetails ?? []
  const succeeded = (t?: VertexTask) => t?.state === 'SUCCEEDED' && !!t.startTime && !!t.endTime
  const configUri = submitted.configUri
  if (v.pipeline.adapter === 'healthpipe-v1') {
    const train = tasks.find((t) => t.taskName === v.template.trainerTask)
    if (succeeded(train)) {
      const archiveUri = train?.outputs?.executed_notebook?.artifacts?.[0]?.metadata?.canonical_run
      ensure(
        archiveUri === v.archiveUri,
        'Trainer canonical_run metadata is missing or outside the authorized archive.',
        409,
      )
      return {
        state: 'succeeded',
        jobState,
        configUri,
        trainer: {
          job: v.job,
          runId: r.id,
          archiveUri,
          state: 'SUCCEEDED',
          startedAt: train!.startTime,
          finishedAt: train!.endTime,
        },
        renderer: tasks.find((t) => t.taskName === 'nbconvert')?.state ?? 'not observed',
      }
    }
  } else {
    const task = tasks.find((t) => t.taskName === v.template.publisher)
    const artifact = task?.outputs?.challenger?.artifacts?.[0]
    if (
      succeeded(task) &&
      artifact &&
      tasks.some((t) => t.taskName === v.template.trainerTask && succeeded(t))
    ) {
      ensure(
        artifact.uri.startsWith(v.archiveUri + '/') && typeof artifact.metadata?.sha256 === 'string',
        'Missing challenger output pin.',
        409,
      )
      return {
        state: 'succeeded',
        jobState,
        configUri,
        trainer: { uri: artifact.uri, sha256: artifact.metadata.sha256, job: j.name },
      }
    }
  }
  if (jobState === 'PIPELINE_STATE_SUCCEEDED')
    throw new Problem(
      'No executed training task for this completed job. Cached or missing evidence is ineligible.',
      409,
    )
  return {
    state: jobState === 'PIPELINE_STATE_CANCELLED' ? 'cancelled' : 'failed',
    jobState,
    error: vertexFailure(j.error, jobState),
  }
}
interface VertexTransport {
  request: (url: string, body?: object) => Promise<Response>
  stage: () => Promise<Staged>
}

// Only observe a task named by this verified template and a job returned
// by Vertex under the exact parent project and location. Never proxy a URL
// from a caller, task annotations or output metadata.
export async function executionSteps(
  r: { resolved: { template: Json; pipeline: { adapter: string } } }, j: Pick<Job, 'name' | 'jobDetail'>, read: (name: string) => Promise<Response>,
): Promise<ExecutionStep[]> {
  const p = r.resolved
  const prefix = j.name.split('/pipelineJobs/')[0] + '/customJobs/'
  const roles = new Map<unknown, ExecutionStep['role']>([
    [p.template.trainerTask, 'trainer'],
    p.pipeline.adapter === 'healthpipe-v1' ? ['nbconvert', 'renderer'] : [p.template.publisher, 'publisher'],
  ])
  const steps: ExecutionStep[] = []
  for (const t of j.jobDetail?.taskDetails ?? []) {
    const role = roles.get(t.taskName)
    if (!role || !t.taskName || !/^[A-Z_]{1,64}$/.test(t.state)) continue
    const step: ExecutionStep = {
      role, task: t.taskName, state: t.state, startedAt: t.startTime, finishedAt: t.endTime,
    }
    const linked = t.executorDetail?.containerDetail?.mainJob
    if (linked?.startsWith(prefix) && /^\d+$/.test(linked.slice(prefix.length))) {
      step.customJob = linked
      if (t.state === 'RUNNING') {
        try {
          const response = await read(linked)
          if (response.ok) {
            const detail = await response.json()
            if (detail.name === linked && /^JOB_STATE_[A-Z_]{1,40}$/.test(detail.state))
              step.computeState = detail.state
          } else await response.body?.cancel()
        } catch {
          // This optional detail must never prevent cancellation or reconciliation.
        }
      }
    }
    steps.push(step)
  }
  return steps.sort((a,b) => a.role === b.role ? a.task.localeCompare(b.task) : a.role === 'trainer' ? -1 : 1)
}

type BeforeSubmit = (tx: Transaction, run: Run) => Promise<void>
export async function managed(ctx: Context, r: Run, submit: boolean, beforeSubmit: BeforeSubmit): Promise<Observation> {
  const { settings: s, pipeline } = r.resolved
  const token = await access(ctx, s.submitter)
  ensure(token, 'Vertex requires an impersonated submitter.')
  return reconcileVertex(ctx, r, submit, {
    request: (url, body) => google(token, url, body),
    stage: async () => {
      const evaluator = await access(ctx, s.evaluator)
      return pipeline.adapter === 'healthpipe-v1'
        ? invoke<Staged>(ctx, 'stage', workerRequest(r), pipeline, evaluator)
        : (await import('./legacy')).legacyStage(ctx, r, evaluator)
    },
  }, beforeSubmit)
}

// Never repeat the fit when Vertex has accepted a request but its response was
// lost. The first network operation, including after restart, is always GET.
export async function reconcileVertex(
  ctx: Context,
  r: Run,
  submit: boolean,
  transport: VertexTransport,
  beforeSubmit?: BeforeSubmit,
): Promise<Observation> {
  const { settings: s, job } = r.resolved
  const base = 'https://' + s.region + '-aiplatform.googleapis.com/v1/'
  const key = 'submitted-' + r.id
  let frozen = await ctx.store.get<Submission>('quota', key)
  let response = await transport.request(base + job)
  if (response.status === 404 && submit) {
    const stage = await transport.stage()
    const { submission, body } = payload(r, stage)
    const accepted = await ctx.store.transaction(async (tx) => {
      const run = await tx.get<Run>('run', r.id)
      const old = await tx.get<Submission>('quota', key)
      ensure(!old || old.fingerprint === submission.fingerprint, 'Submission fingerprint changed.', 409)
      if (run?.execution !== 'running') return false
      await beforeSubmit?.(tx, run)
      if (!old) tx.put('quota', key, submission, { project: false })
      return true
    })
    if (!accepted) return { state: 'running', jobState: 'cancellation pending' }
    frozen = submission
    const url = base + job.slice(0, job.lastIndexOf('/')) + '?pipelineJobId=' + r.id
    const creation = await transport.request(url, body)
    if (creation.status === 400)
      return {
        state: 'failed',
        jobState: 'rejected',
        error: 'Vertex rejected the request. Check task limits, service account and network.',
      }
    if (!creation.ok && creation.status !== 409)
      throw new Problem('Vertex submission returned HTTP ' + creation.status + '. Recover the same job.', 503)
    response = await transport.request(base + job)
  }
  if (response.status === 404 && !submit && !frozen)
    return {
      state: r.execution === 'cancel requested' ? 'cancelled' : 'failed',
      jobState: 'not submitted',
      error: 'Submission cancelled or authorization revoked.',
    }
  ensure(
    response.ok && frozen,
    'Cannot reconcile Vertex job (HTTP ' +
      response.status +
      '). Check observation permission and the submission ledger.',
    503,
  )
  const observed: Job = await response.json()
  const result = inspect(r, frozen, observed)
  if (
    r.execution === 'cancel requested' &&
    result.state === 'running' &&
    result.jobState !== 'PIPELINE_STATE_CANCELLING'
  ) {
    const cancelled = await transport.request(base + job + ':cancel', {})
    ensure(
      cancelled.ok || cancelled.status === 409 || cancelled.status === 400,
      'Vertex cancellation not confirmed.',
      503,
    )
  }
  const steps = await executionSteps(r, observed, (name) => transport.request(base + name + '?fields=name,state'))
  if (steps.length) result.steps = steps
  return result
}
