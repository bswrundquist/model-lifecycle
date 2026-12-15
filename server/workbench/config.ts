import { z } from 'zod'
import { policyMetrics } from '../../src/workbenchMetrics'
import { simplePolicies } from '../../src/operatingRules'
import { resolve, sep } from 'node:path'
import type {
  Settings,
  RequestSpec,
  Configuration,
  Preview,
  Profile,
  Binding,
  Dataset,
  Model,
  Pipeline,
  Run,
} from '../../src/corporate'
import { requireRole, policy, checkBoundary, type Principal } from './auth'
import { digest, ensure, safeData, all, type Context } from './core'
import type { Transaction } from '../catalog/types'
const string = z.string().trim().min(1).max(512)
const slug = z.string().regex(/^[a-z][a-z0-9-]{0,61}$/)
const id = z.string().regex(/^[a-z][a-z0-9-]{0,127}$/)
const sha = z.string().regex(/^[a-f0-9]{64}$/)
const positive = z.number().int().positive()
const task = z.enum(['binary', 'multiclass', 'regression'])
const base = { id, revision: z.number().int().nonnegative() }
const overrideKeys = ['budget', 'timeoutSeconds', 'featureSet', 'operatingRule'] as const
const probability = z.number().min(0).max(1)
const cost = z.number().nonnegative().max(1e12)
export const adjustableRule = z.union([
  z.strictObject({ deployment: z.literal('best_f_beta'), beta: z.number().positive() }),
  z.strictObject({ deployment: z.literal('min_cost'), fp_cost: cost, fn_cost: cost })
    .refine(r => r.fp_cost > 0 || r.fn_cost > 0, 'At least one error cost must be positive.'),
  z.strictObject({ deployment: z.literal('recall_at_min_precision'), min_precision: probability }),
  z.strictObject({ deployment: z.literal('precision_at_min_recall'), min_recall: probability }),
  z.strictObject({ deployment: z.literal('recall_at_max_alert_rate'), max_alert_rate: probability }),
])
export const operatingRule = z.union([
  z.strictObject({ deployment: z.enum(simplePolicies) }),
  z.strictObject({ deployment: z.literal('fixed'), fixed: probability }),
  ...adjustableRule.options,
  z.strictObject({ min_confidence: probability }),
])
const overrides = z.strictObject({
  budget: positive.max(10000),
  timeoutSeconds: positive.min(30).max(86400),
  featureSet: z.enum(['weak', 'partial', 'all']),
  operatingRule: operatingRule.optional(),
})
const settings = overrides.extend({
  project: slug,
  region: slug,
  runner: string,
  evaluator: string,
  submitter: string,
  metadataStore: string,
  artifactProject: slug,
  pipelineProject: slug.optional(),
  configProject: slug.optional(),
  evaluationProject: slug.optional(),
  artifactRoot: string,
  pipelineRoot: string,
  configRoot: string,
  evaluationRoot: string,
  network: string.optional(),
  encryptionKey: string.optional(),
  costCenter: slug,
  cpu: positive.max(96),
  memory: positive.max(624),
  concurrency: positive.max(100),
  retries: z.number().int().min(0).max(10),
})
const rule = z.strictObject({
  metric: z.string().regex(/^[a-z][a-z0-9_]*$/),
  direction: z.enum(['maximize', 'minimize']),
  quality: z.number(),
})
const gate = z.enum(['training', 'acceptance', 'handoff'])
const policySchema = rule.extend({
  margin: z.number().nonnegative(),
  relative: z.boolean(),
  guardrails: z.array(rule).max(10),
  minRows: positive,
  requireCard: z.boolean(),
  approvals: z.array(gate),
  approverRole: z.enum(['approver', 'administrator', 'contributor']),
  separateDuties: z.boolean(),
})
const image = string.regex(/^[a-z0-9.-]+\/[\w./-]+@sha256:[0-9a-f]{64}$/)
export const schemas = {
  models: z.strictObject({
    ...base,
    id: slug,
    name: string,
    family: string.optional(),
    task,
    target: string,
    horizon: positive.optional(),
    population: string.optional(),
    owner: string,
    purpose: string,
  }),
  profiles: z.strictObject({
    ...base,
    id: slug,
    name: string,
    settings: settings.partial(),
    destinations: z.array(slug),
  }),
  bindings: z.strictObject({
    ...base,
    model: slug,
    environment: slug,
    profile: slug,
    settings: settings.partial(),
    dataset: id,
    pipeline: id,
    policy: policySchema,
    allowOverrides: z.array(z.enum(overrideKeys)),
  }),
  datasets: z.strictObject({
    ...base,
    model: slug,
    environment: slug,
    task,
    target: string,
    inputManifest: string,
    manifestSha256: sha,
    fingerprint: sha,
    rows: positive,
    owner: string,
    sensitivity: string,
    split: string,
    features: z.array(string).min(1),
    contractVersion: string,
    dataProject: slug,
    sourceBigQuery: z.strictObject({ project: slug, dataset: string, location: string }).optional(),
  }),
  pipelines: z.strictObject({
    ...base,
    name: string,
    adapter: z.enum(['healthpipe-v1', 'legacy-v1']),
    entryPoint: z.string().regex(/^[a-z][a-z0-9_-]{0,80}$/),
    task,
    split: string,
    repository: string,
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    ref: string.optional(),
    secretRef: string.optional(),
    templateUri: string.optional(),
    templateSha256: sha.optional(),
    trainImage: image.optional(),
    renderImage: image.optional(),
    qualified: z.boolean().optional(),
  }),
}
export const configSchema = z
  .strictObject({
    models: z.array(schemas.models),
    profiles: z.array(schemas.profiles),
    bindings: z.array(schemas.bindings),
    datasets: z.array(schemas.datasets),
    pipelines: z.array(schemas.pipelines),
  })
  .partial()
export const requestSchema = z.strictObject({
  model: slug,
  environment: slug,
  pipeline: id.optional(),
  dataset: id.optional(),
  sourceRunId: id.optional(),
  retryOf: id.optional(),
  overrides: overrides.partial().optional(),
})
export const commandSchema = z.strictObject({
  action: z.enum([
    'launch',
    'retry',
    'refresh',
    'cancel',
    'approve',
    'reject',
    'accept',
    'handoff',
    'repair',
    'reconcile',
  ]),
  key: z.string().regex(/^[\w.-]{1,128}$/),
  runId: id,
  request: requestSchema.optional(),
  hash: sha.optional(),
  reason: string.optional(),
  gate: gate.optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
})
export const defaults = {
  budget: 3,
  timeoutSeconds: 1800,
  featureSet: 'all',
  cpu: 2,
  memory: 8,
  retries: 3,
  concurrency: 2,
} as const
export const bindingId = (model: string, environment: string) => model + '--' + environment
export function merge(profile: Profile, binding: Binding, request: RequestSpec) {
  const values: Record<string, unknown> = {},
    origins: Record<string, string> = {}
  for (const key of Object.keys(request.overrides ?? {}))
    ensure(
      binding.allowOverrides.some((k) => k === key),
      'Run override is not allowed for ' + key,
    )
  for (const [origin, source] of Object.entries({
    platform: defaults,
    profile: profile.settings,
    binding: binding.settings,
    request: request.overrides ?? {},
  })) {
    for (const [key, value] of Object.entries(source)) {
      values[key] = value
      origins[key] = origin
    }
  }
  return { settings: settings.parse(values) as Settings, origins }
}
export const keys = ['models', 'profiles', 'bindings', 'datasets', 'pipelines'] as const
export async function configuration(ctx: Context): Promise<Configuration> {
  const [models, profiles, bindings, datasets, pipelines] = await Promise.all([
    all<Model>(ctx.store, 'model'),
    all<Profile>(ctx.store, 'profile'),
    all<Binding>(ctx.store, 'binding'),
    all<Dataset>(ctx.store, 'dataset'),
    all<Pipeline>(ctx.store, 'pipeline'),
  ])
  return { models, profiles, bindings, datasets, pipelines }
}
export function checkMetrics(b: Binding, p: Pipeline) {
  const available = p.adapter === 'legacy-v1' ? ['roc_auc'] : policyMetrics[p.task]
  for (const rule of [b.policy, ...b.policy.guardrails]) {
    ensure(
      available.includes(rule.metric),
      rule.metric +
        ' is not a supported ' +
        p.task +
        ' decision metric for ' +
        p.adapter +
        '. Choose a metric in the champion rule.',
    )
  }
}
// Validate every declaration before coalescing checks on shared buckets. A Map
// literal could silently drop a conflicting owner for a second auxiliary root.
export function bucketOwners(s: Settings, d: Dataset) {
  const archive = new URL(s.artifactRoot).host
  const owners = new Map([[archive, s.artifactProject]])
  for (const key of ['pipeline', 'config', 'evaluation'] as const) {
    const bucket = new URL(s[`${key}Root`]).host
    const owner = s[`${key}Project`] ?? (bucket === archive ? s.artifactProject : undefined)
    ensure(owner, 'Specify the owning project for ' + key + ' storage.')
    ensure(
      !owners.has(bucket) || owners.get(bucket) === owner,
      'Conflicting owning projects for ' + bucket + '. Check the ' + key + ' storage settings.',
    )
    owners.set(bucket, owner)
  }
  const publication = new URL(d.inputManifest).host
  ensure(!owners.has(publication), 'Use a separate publisher-owned input bucket.')
  owners.set(publication, d.dataProject)
  return owners
}
export function checkSettings(ctx: Context, s: Settings, d: Dataset, p: Pipeline) {
  if (s.operatingRule) {
    ensure(p.adapter === 'healthpipe-v1' && p.task !== 'regression',
      'Operating rules require a Healthpipe classification pipeline.')
    ensure((p.task === 'binary') === ('deployment' in s.operatingRule),
      'Use a binary threshold policy for binary outcomes and a minimum confidence for multiclass.')
  }
  ensure(
    Boolean(p.templateUri) === Boolean(p.templateSha256),
    'Supply both the immutable template URI and digest.',
  )
  const roots = [s.artifactRoot, s.evaluationRoot, s.configRoot, s.pipelineRoot]
  if (ctx.mode === 'local') {
    ensure(
      [...roots, d.inputManifest].every((path) => resolve(path).startsWith(ctx.root + sep)),
      'Local data and outputs must be inside this workspace.',
    )
  } else {
    ensure(
      roots.every((path) => /^gs:\/\/[a-z0-9.-]+(\/[a-zA-Z0-9_.-]+)*$/.test(path) && !path.includes('..')),
      'Expected approved GCS output roots.',
    )
    ensure(
      /^gs:\/\/[a-z0-9.-]+\/[^?#]+#[1-9]\d*$/.test(d.inputManifest),
      'Destination publication requires its object generation.',
    )
    bucketOwners(s, d)
    ensure(
      !s.encryptionKey || s.encryptionKey.includes('/locations/' + s.region + '/'),
      'Encryption key and compute must be in the same location.',
    )
    ensure(
      s.metadataStore === 'projects/' + s.project + '/locations/' + s.region + '/metadataStores/default',
      'Vertex requires the default metadata store in this execution region.',
    )
    ensure(p.trainImage && (p.adapter === 'legacy-v1' || p.renderImage), 'Supply digest-qualified images.')
    if (p.templateSha256)
      ensure(
        policy(ctx).allowedTemplates.includes(p.templateSha256),
        'Ask the deployment owner to approve this immutable template digest.',
        403,
      )
    checkBoundary(
      ctx,
      s,
      d,
      [p.trainImage, p.renderImage].filter((i): i is string => !!i),
    )
  }
}
export async function reviewConfig(
  ctx: Context,
  a: Principal,
  value: unknown,
  commitHash?: string,
): Promise<Preview> {
  const patch = configSchema.parse(value)
  safeData(patch)
  const version = await ctx.store.get<{ revision: number }>('quota', 'configuration')
  const c = await configuration(ctx)
  const changes: string[] = [],
    unresolved: string[] = [],
    affected = new Set<string>()
  const writes: {
    kind: string
    value: Model | Pipeline | Profile | Dataset | Binding
    model?: string
    environment?: string
  }[] = []
  for (const key of keys) {
    const seen = new Set<string>()
    for (const row of patch[key] ?? []) {
      const model = 'model' in row ? row.model : key === 'models' ? row.id : undefined
      const environment = 'environment' in row ? row.environment : key === 'profiles' ? row.id : undefined
      requireRole(a, model ?? '*', environment ?? '*', 'administrator')
      ensure(!seen.has(row.id), 'Duplicate ' + key + ' record ' + row.id)
      seen.add(row.id)
      const list = c[key] as (typeof row)[]
      const previous = list.find((x) => x.id === row.id)
      if (previous && 'model' in previous)
        ensure(
          previous.model === model && previous.environment === environment,
          'Resource ownership cannot be reassigned.',
        )
      if ('adapter' in row) {
        delete row.qualified
        ensure(
          /^https:\/\/[A-Za-z0-9.-]+\/[\w./-]+$/.test(row.repository),
          'Use an HTTPS Git source without credentials.',
        )
        if (row.secretRef && !Object.hasOwn(policy(ctx).secrets, row.secretRef))
          unresolved.push('Unknown Git secret reference ' + row.secretRef)
      }
      if (
        previous &&
        digest({ ...previous, revision: 0, qualified: undefined }) === digest({ ...row, revision: 0 })
      )
        continue
      ensure(
        row.revision === (previous?.revision ?? 0),
        'Stale revision for ' + row.id + '. Export the current configuration and review changes.',
        409,
      )
      if (previous && key === 'models' && 'target' in row && 'target' in previous)
        ensure(
          row.target === previous.target &&
            row.task === previous.task &&
            ('horizon' in row ? row.horizon : undefined) ===
              ('horizon' in previous ? previous.horizon : undefined),
          'Use a new model ID for a different task, target or horizon.',
        )
      const fields = Object.keys(row).filter(
        (k) => digest([Reflect.get(row, k)]) !== digest([previous ? Reflect.get(previous, k) : undefined]),
      )
      changes.push((previous ? 'Update ' : 'Add ') + key + ' / ' + row.id + ' · ' + fields.join(', '))
      row.revision++
      if (previous) list.splice(list.indexOf(previous), 1)
      list.push(row)
      writes.push({ kind: key.slice(0, -1), value: row, model, environment })
      if (model) affected.add(model)
    }
  }
  ensure(writes.length <= 150, 'Import at most 150 records at a time.')
  const quota = new Map<string, number>()
  for (const profile of c.profiles)
    for (const dest of profile.destinations)
      if (dest === profile.id || !c.profiles.some((p) => p.id === dest))
        unresolved.push('Invalid destination ' + dest + ' on ' + profile.id)
  for (const b of c.bindings) {
    if (
      writes.some(
        (w) =>
          (w.kind === 'profile' && w.value.id === b.profile) ||
          (w.kind === 'pipeline' && w.value.id === b.pipeline),
      )
    )
      affected.add(b.model)
    const m = c.models.find((m) => m.id === b.model),
      p = c.profiles.find((p) => p.id === b.profile),
      d = c.datasets.find((d) => d.id === b.dataset),
      pipe = c.pipelines.find((v) => v.id === b.pipeline)
    if (
      !p ||
      !m ||
      !d ||
      !pipe ||
      b.id !== bindingId(b.model, b.environment) ||
      p.id !== b.environment ||
      d.environment !== b.environment ||
      d.model !== b.model ||
      m.task !== d.task ||
      m.target !== d.target ||
      pipe.task !== m.task ||
      pipe.split !== d.split
    ) {
      unresolved.push('Check model, environment, target, split, profile and pipeline on ' + b.id)
      continue
    }
    try {
      const { settings: s } = merge(p, b, b)
      checkSettings(ctx, s, d, pipe)
      checkMetrics(b, pipe)
      const key = s.project + '/' + s.region
      ensure(
        !quota.has(key) || quota.get(key) === s.concurrency,
        'Use one shared concurrency limit for ' + key,
      )
      quota.set(key, s.concurrency)
    } catch (e) {
      unresolved.push(b.id + ' · ' + (e instanceof Error ? e.message : 'Invalid settings'))
    }
  }
  const hash = digest({ version, patch, actor: a.id })
  if (commitHash !== undefined) {
    ensure(commitHash === hash, 'Configuration changed. Preview again.', 409)
    ensure(!unresolved.length, unresolved.join(' • '))
    if (writes.length)
      await ctx.store.transaction(async (tx) => {
        ensure(
          digest(await tx.get('quota', 'configuration')) === digest(version),
          'Concurrent change. Preview again.',
          409,
        )
        tx.put('quota', 'configuration', { revision: (version?.revision ?? 0) + 1 }, { project: false })
        for (const w of writes)
          tx.put(w.kind, w.value.id, w.value, {
            actor: a.id,
            action: 'configure',
            model: w.model,
            environment: w.environment,
          })
      })
  }
  return { changes, affected: [...affected], unresolved, hash }
}
export async function verifyRevisions(tx: Transaction, run: Run) {
  const r = run.resolved
  for (const [kind, item] of Object.entries({
    model: r.model,
    profile: r.profile,
    binding: r.binding,
    dataset: r.dataset,
    pipeline: r.pipeline,
  })) {
    if (kind === 'pipeline' && run.request.sourceRunId) continue
    const row = await tx.get<{ revision: number }>(kind, item.id)
    ensure(row && row.revision === item.revision, 'Configuration changed since review. Preflight again.', 409)
  }
}
