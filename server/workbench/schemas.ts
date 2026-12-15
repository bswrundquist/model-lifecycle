import { z } from 'zod'
import { writeFile, mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { configSchema, schemas, requestSchema } from './config'
import { metricInspection } from './metricInspection'
import { monthlyExport } from './monthlyContract'
import { appRoot } from './core'
const text = z.string().min(1)
const sha = z.string().regex(/^[0-9a-f]{64}$/)
const json = z.record(z.string(), z.json())
const instant = z.iso.datetime({ offset: true })
const metric = z.number().nullable()
const metrics = z.record(text, metric)
const artifact = z.strictObject({
  kind: text,
  path: text,
  uri: text,
  generation: z.string().regex(/^([1-9][0-9]*|[0-9a-f]{64})$/),
  sha256: sha,
  size: z.number().int().nonnegative(),
  contentType: text,
})
const basis = z.looseObject({
  id: sha,
  rows: z.number().int().positive(),
  patients: z.number().int().positive(),
  positives: z.number().int().nonnegative().nullable().optional(),
  task: text,
  target: text,
})
const pins = z.looseObject({
  sha256: sha,
  uri: text,
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  entryPoint: text,
  cache: z.literal(false),
})
const resolved = z.looseObject({
  hash: sha,
  model: schemas.models,
  binding: schemas.bindings,
  profile: schemas.profiles,
  pipeline: schemas.pipelines,
  dataset: schemas.datasets,
  settings: json,
  origins: z.record(text, text),
  catalog: json,
  template: pins,
  config: json,
  configSha256: sha,
  configUri: text,
  archiveUri: text,
  job: text,
  basis,
  split: json,
})
const approval = z.strictObject({
  gate: z.enum(['training', 'acceptance', 'handoff']),
  actor: text,
  role: text,
  at: instant,
  reason: text,
  approved: z.boolean(),
  context: sha,
})
const decision = z.looseObject({
  hash: sha,
  eligible: z.boolean(),
  policy: schemas.bindings.shape.policy,
  incumbentRevision: z.number().int().nonnegative(),
  reasons: z.array(text),
  comparisons: z
    .array(
      z.looseObject({
        kind: z.enum(['champion', 'previous', 'internal', 'dummy']),
        candidate: metric,
        baseline: metric,
        improvement: metric,
        rawDelta: metric,
        relative: metric,
        comparable: z.boolean(),
        outcome: text,
        basisId: sha,
      }),
    )
    .min(3),
})
const scope = { model: text, environment: text, runId: text, operationId: text }
const receipt = z.looseObject({
  schemaVersion: z.literal(1),
  ...scope,
  adapter: z.enum(['healthpipe-v1', 'legacy-v1']),
  producer: text,
  attempt: z.number().int().positive(),
  job: text,
  task: text,
  target: text,
  archiveUri: text,
  configUri: text,
  configSha256: sha,
  template: pins,
  config: json,
  dataset: json,
  split: json,
  basis,
  metrics,
  internal: metrics,
  dummy: metrics.optional(),
  selectedModel: z.looseObject({ id: text, family: text }),
  runtime: z.looseObject({
    inputSchema: z.json(),
    outputSchema: z.json(),
    fixture: z.json(),
    expectedOutput: z.json(),
  }),
  parity: z.literal(true),
  startedAt: instant,
  finishedAt: instant,
  card: artifact.nullable(),
  artifacts: z.array(artifact).min(1),
})
export const handoffSchema = z.strictObject({
  schemaVersion: z.literal(1),
  exportType: z.literal('handoff'),
  ...scope,
  id: text,
  issuer: text,
  createdAt: instant,
  digest: sha,
  lineage: requestSchema,
  configuration: resolved,
  receipt,
  card: artifact.nullable(),
  selectionDecision: decision.optional(),
  decision,
  approvals: z.array(approval),
  champion: z.strictObject({
    id: text,
    model: text,
    environment: text,
    revision: z.number().int().positive(),
    runId: text,
    actor: text,
    at: instant,
  }),
})
const envelope = z.strictObject({
  schemaVersion: z.literal(1),
  exportType: text,
  id: text,
  createdAt: instant,
  provenance: z.strictObject({
    producer: z.literal('model-lifecycle'),
    revision: z.union([text, z.number(), z.null()]),
  }),
  value: z.json(),
})
export const contracts = {
  configuration: configSchema,
  export: envelope,
  'metric-check': envelope.extend({ exportType: z.literal('metric-check'), value: metricInspection }),
  'monthly-report': envelope.extend({ exportType: z.literal('monthly-report'), value: monthlyExport }),
  'source-manifest': envelope.extend({
    exportType: z.literal('source-manifest'),
    value: z.strictObject({
      revision: z.number().int().nonnegative(),
      dataset: schemas.datasets,
      manifest: z.strictObject({
        ok: z.literal(true),
        at: instant,
        schema: z.record(text, text),
        coverage: z.array(text).nullable(),
        definition: text,
        population: text,
        rowKey: text,
        groupKey: text.nullable(),
        table: text,
        tableSha256: sha,
        assignment: text,
        assignmentSha256: sha,
        shards: z.array(z.strictObject({ uri: text, sha256: sha })).min(1),
      }),
    }),
  }),
  receipt,
  handoff: handoffSchema,
  decision,
  resolved,
  approval,
  artifact,
}
export async function publishSchemas(check = false) {
  const dir = join(appRoot, 'public/contracts/workbench')
  await mkdir(dir, { recursive: true })
  for (const [name, schema] of Object.entries(contracts)) {
    const path = join(dir, name + '-v1.schema.json')
    const document =
      JSON.stringify(
        {
          title: 'Model Lifecycle ' + name + ' v1',
          ...z.toJSONSchema(schema, { target: 'draft-2020-12', reused: 'ref' }),
        },
        null,
        2,
      ) + '\n'
    if (!check) await writeFile(path, document)
    else if ((await readFile(path, 'utf8')) !== document)
      throw Error('Schema changed. Run npm run wb:schemas and review ' + name)
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  await publishSchemas(process.argv.includes('--check'))
