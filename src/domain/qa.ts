import { z } from 'zod'

const pin = z.object({
  uri: z.string().startsWith('gs://'),
  generation: z.string().regex(/^[1-9]\d*$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
})
export const promotedDataSchema = z.object({
  dataset: pin,
  split: pin,
  /** Training inputs and registration published in the destination, so it can train and score. */
  input: pin.optional(),
  registration: pin.optional(),
})
export type PromotedData = z.infer<typeof promotedDataSchema>

const evaluationSchema = z.object({
  outcome: z.enum(['passed', 'failed']),
  model_version_id: z.string(),
  score: z.number(),
  bundle: pin.extend({ objects: z.unknown().optional() }).passthrough(),
  report: pin,
})
export const environmentEnvelopeSchema = z.object({
  schema_version: z.literal('3.0'),
  kind: z.literal('environment_handoff'),
  mode: z.literal('live'),
  handoff_id: z.string(),
  prepared_at: z.iso.datetime(),
  environment: z.enum(['qa', 'prod']),
  champion: z.object({
    schema_version: z.literal('3.0'),
    project_id: z.string(),
    champion_revision: z.number().int().positive(),
    model_version_id: z.string(),
    pipeline_model_version_id: z.string(),
    artifacts: z.object({ manifest_uri: z.string(), manifest_generation: z.string() }),
    selection: z.object({ decision_id: z.string(), evidence_kind: z.literal('measured') }),
  }),
  destination: z.object({
    vertex: z.object({ project_id: z.string(), region: z.string() }),
    input_data: z.object({ project_id: z.string(), bucket_uri: z.string(), promoted_data: promotedDataSchema }),
    artifact_store: z.object({ project_id: z.string(), planned_prefix: z.string() }),
  }),
  training_run: z.object({ run: z.string() }).passthrough(),
  evaluation: evaluationSchema.passthrough(),
  qa: z
    .object({
      handoff_id: z.string(),
      training_run: z.object({ run: z.string() }).passthrough(),
      evaluation: evaluationSchema.extend({ outcome: z.literal('passed') }).passthrough(),
    })
    .passthrough()
    .optional(),
})
