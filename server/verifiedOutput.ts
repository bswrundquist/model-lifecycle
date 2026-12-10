import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import type { StageBinding } from '../src/domain/bindings'
import type { ObjectPin } from '../src/domain/evidence'
const exec = promisify(execFile)
interface Job {
  serviceAccount: string
  state: string
  name: string
  jobDetail?: {
    taskDetails?: {
      outputs?: Record<string, { artifacts?: { uri: string; metadata?: { sha256?: string } }[] }>
    }[]
  }
}
type EvidenceReader = (url: URL | string) => Promise<Response>

async function authenticatedReader(): Promise<EvidenceReader> {
  const { stdout } = await exec('gcloud', ['auth', 'print-access-token'], { timeout: 15000 })
  return async (url) => {
    const response = await fetch(url, {
      headers: { Authorization: 'Bearer ' + stdout.trim() },
      signal: AbortSignal.timeout(20000),
    })
    if (!response.ok) throw Error('Unable to read cloud evidence (HTTP ' + response.status + ').')
    return response
  }
}

export async function verifiedOutput({
  binding,
  producer,
  run,
  output,
  savedReport,
}: {
  binding: StageBinding
  producer: string
  run: string
  output: 'qa_result' | 'measurement'
  savedReport?: ObjectPin
}, authorize = authenticatedReader): Promise<{ run: string; report: ObjectPin; value: unknown }> {
  const match =
    /^projects\/([a-z0-9-]+)\/locations\/([a-z0-9-]+)\/pipelineJobs\/([a-z][a-z0-9-]{0,127})$/.exec(run)
  if (!match || ![binding.project, binding.number].includes(match[1]) || binding.region !== match[2])
    throw Error('Select a run from the bound project and region.')
  const read = await authorize()
  const job: Job = await (
    await read('https://' + binding.region + '-aiplatform.googleapis.com/v1/' + run)
  ).json()
  if (job.serviceAccount !== producer || job.state !== 'PIPELINE_STATE_SUCCEEDED')
    throw Error('A successful run from the authorized producer is required.')
  const objects = job.jobDetail?.taskDetails?.flatMap((t) => t.outputs?.[output]?.artifacts ?? []) ?? []
  const [object] = objects
  if (
    objects.length !== 1 ||
    !object.uri.startsWith('gs://' + binding.artifactBucket + '/') ||
    !/^[a-f0-9]{64}$/.test(object.metadata?.sha256 ?? '')
  )
    throw Error('Publish one digest-pinned ' + output + ' output in the bound artifact bucket.')
  const url = new URL(
    'https://storage.googleapis.com/storage/v1/b/' +
      binding.artifactBucket +
      '/o/' +
      encodeURIComponent(object.uri.split('/').slice(3).join('/')),
  )
  if (savedReport) {
    if (savedReport.uri !== object.uri || savedReport.sha256 !== object.metadata?.sha256)
      throw Error('The authorized run output differs from the saved report.')
    url.searchParams.set('generation', savedReport.generation)
  }
  const meta = await (await read(url)).json()
  if (savedReport && meta.generation !== savedReport.generation)
    throw Error('Could not verify the saved report generation.')
  if (!/^[1-9]\d*$/.test(meta.generation) || !(Number(meta.size) > 0 && Number(meta.size) <= 131072))
    throw Error('The report exceeds the size limit or has no generation.')
  url.search = new URLSearchParams({
    alt: 'media',
    generation: meta.generation,
    ifGenerationMatch: meta.generation,
  }).toString()
  const bytes = Buffer.from(await (await read(url)).arrayBuffer()),
    sha256 = createHash('sha256').update(bytes).digest('hex')
  if (sha256 !== object.metadata?.sha256)
    throw Error('The object differs from the digest recorded by the authorized run.')
  return {
    run: job.name,
    report: { uri: object.uri, generation: meta.generation, sha256 },
    value: JSON.parse(bytes.toString('utf8')),
  }
}
