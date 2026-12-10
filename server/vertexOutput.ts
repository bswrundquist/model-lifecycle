import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { parseChallengerReport } from '../src/domain/releases'
import type { VertexConnection, VertexSource } from '../src/domain/vertex'

const exec = promisify(execFile)
const maxReportBytes = 128 * 1024
export interface Job {
  displayName?: string
  createTime?: string
  startTime?: string
  templateUri?: string
  pipelineSpec?: unknown
  runtimeConfig?: { gcsOutputDirectory: string; parameterValues: Record<string, unknown> }
  name: string
  state: string
  endTime?: string
  serviceAccount: string
  labels: Record<string, string>
  error?: { message?: string }
  jobDetail?: {
    taskDetails?: {
      taskName?: string
      startTime?: string
      endTime?: string
      outputs?: Record<string, { artifacts?: { uri: string; metadata?: { sha256?: string; training_result_sha256?: string } }[] }>
    }[]
  }
}

export type Read = (url: URL, options?: RequestInit) => Promise<Response>
export async function cloudJson<T>(url: URL, read: Read): Promise<T> {
  const response = await read(url)
  if (!response.ok)
    throw Error(
      `Google Cloud returned HTTP ${response.status} for ${url.hostname}. Check the local gcloud login and read permissions.`,
    )
  return response.json() as Promise<T>
}

export async function readNomination(
  config: VertexConnection,
  job: Job,
  read: Read,
  output: 'challenger' | 'trial' = 'challenger',
  generation?: string,
): Promise<{ report: ReturnType<typeof parseChallengerReport>; source: VertexSource }> {
  const outputs =
    job.jobDetail?.taskDetails?.flatMap((t) => t.outputs?.[output]?.artifacts ?? []) ?? []
  const unique = [...new Map(outputs.map((o) => [o.uri + '#' + o.metadata?.sha256, o])).values()]
  if (unique.length !== 1)
    throw Error('Publish exactly one task output artifact named ' + output + '.')
  const [{ uri, metadata }] = unique
  if (!uri.startsWith(config.root) || !metadata?.sha256?.match(/^[0-9a-f]{64}$/))
    throw Error(
      'Publish the report under the configured pipeline root with its SHA-256 in artifact metadata.',
    )
  const [, , bucket, ...parts] = uri.split('/')
  const object = new URL(
    'https://storage.googleapis.com/storage/v1/b/' +
      bucket +
      '/o/' +
      encodeURIComponent(parts.join('/')),
  )
  object.searchParams.set('fields', 'size,generation')
  if (generation) object.searchParams.set('generation', generation)
  const meta = await cloudJson<{ generation: string; size: string }>(object, read)
  if (
    !/^[1-9]\d*$/.test(meta.generation) ||
    (generation !== undefined && generation !== meta.generation) ||
    !(Number(meta.size) > 0 && Number(meta.size) <= maxReportBytes)
  )
    throw Error('The challenger output must be a versioned JSON report of at most 128 KiB.')
  object.search = new URLSearchParams({
    alt: 'media',
    generation: meta.generation,
    ifGenerationMatch: meta.generation,
  }).toString()
  const media = await read(object)
  if (!media.ok) throw Error('The pinned challenger report could not be read from GCS.')
  const bytes = Buffer.from(await media.arrayBuffer())
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (sha256 !== metadata.sha256)
    throw Error('The GCS report differs from the digest recorded by Vertex.')
  const report = parseChallengerReport(JSON.parse(bytes.toString('utf8')))
  const jobWithProjectId = job.name.replace(
    /^projects\/[^/]+\//,
    'projects/' + config.project + '/',
  )
  if (
    report.project_id !== config.modelProject ||
    ![job.name, jobWithProjectId].includes(report.pipeline_run_ref)
  )
    throw Error('The report must identify the model project and the same Vertex pipeline run.')
  return {
    report,
    source: {
      run: job.name,
      uri,
      generation: meta.generation,
      sha256,
      completedAt: job.endTime,
      binding: config.binding,
    },
  }
}

export async function cloudReader(): Promise<Read> {
  const { stdout } = await exec('gcloud', ['auth', 'print-access-token'], { timeout: 15000 }).catch(
    () => {
      throw Error('Sign in with gcloud on the workspace server.')
    },
  )
  return (url, options) =>
    fetch(url, {
      ...options,
      headers: { Authorization: 'Bearer ' + stdout.trim() },
      signal: AbortSignal.timeout(20000),
    })
}
