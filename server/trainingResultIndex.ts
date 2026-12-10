import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { VertexConnection } from '../src/domain/vertex'
import { readNomination, type Job, type Read } from './vertexOutput'

export const validationSchema = z.strictObject({
  score: z.number().min(0).max(1),
  metric: z.literal('roc_auc'),
  scorer: z.literal('scoring-v1'),
  dataset: z.string(),
  split: z.string(),
  target: z.string(),
  population: z.string().regex(/^[0-9a-f]{64}$/),
  rows: z.number().int().positive(),
  patients: z.number().int().positive(),
  positives: z.number().int().positive(),
  bundle: z.strictObject({
    uri: z.string(),
    generation: z.string(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
})
export type Validation = z.infer<typeof validationSchema>
const ingestedSchema = z.object({
  schema_version: z.literal('1.0'),
  run: z.string(),
  launchFingerprint: z.string(),
  event: z.object({ sha256: z.string() }),
  report: z.unknown(),
  source: z.object({ uri: z.string(), generation: z.string(), sha256: z.string() }),
  training_metrics: z.object({ rows: z.number().int().positive(), positives: z.number().int().positive() }),
  validation: validationSchema,
})

export async function loadTrainingResult({ config, job, read }: {
  config: VertexConnection
  job: Job
  read: Read
}) {
  const artifacts = job.jobDetail?.taskDetails?.flatMap(
    (task) => task.outputs?.challenger?.artifacts ?? [],
  ) ?? []
  const digest = artifacts.find((artifact) => artifact.metadata?.training_result_sha256)
    ?.metadata?.training_result_sha256
  if (!digest || !config.root.startsWith('gs://' + config.project + '-pipeline-runs/'))
    return { state: 'legacy' } as const
  const id = job.name.split('/').at(-1)!
  const object = encodeURIComponent('verified-training-results/v1/' + id + '.json')
  const url = new URL(
    'https://storage.googleapis.com/storage/v1/b/' + config.project + '-training-results/o/' + object,
  )
  url.searchParams.set('alt', 'media')
  const response = await read(url)
  if (response.status === 404) return { state: 'pending' } as const
  if (!response.ok)
    throw Error('Could not read the training ingestion receipt (HTTP ' + response.status + ').')
  const body = ingestedSchema.parse(await response.json())
  if (
    body.run !== job.name || body.launchFingerprint !== (job.labels.ml_receipt ?? '') ||
    body.event.sha256 !== digest
  )
    throw Error('The ingestion receipt differs from the Vertex run.')
  const nomination = await readNomination(config, job, read, 'challenger', body.source.generation)
  const { uri, generation, sha256 } = nomination.source
  const training = nomination.report.training_data
  if (
    !isDeepStrictEqual(body.source, { uri, generation, sha256 }) ||
    !isDeepStrictEqual(body.report, nomination.report) ||
    body.validation.dataset !== training?.dataset_version_id ||
    body.validation.split !== training.split_version_id ||
    body.validation.target !== training.target ||
    body.validation.bundle.uri !== nomination.report.artifacts.manifest_uri ||
    body.validation.bundle.generation !== nomination.report.artifacts.manifest_generation
  )
    throw Error('The ingestion receipt does not match the verified challenger report.')
  return {
    state: 'received',
    output: { ...nomination, validation: body.validation, trainingMetrics: body.training_metrics },
  } as const
}
