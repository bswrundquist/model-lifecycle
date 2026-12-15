import type {
  Model,
  Profile,
  Binding,
  Dataset,
  Pipeline,
  Review,
  Resolved,
  RequestSpec,
  Run,
  Settings,
  Json,
} from '../../src/corporate'
import { digest, ensure, describe, now, safeData, uid, type Context } from './core'
import { can, requireRole, type Principal } from './auth'
import { bindingId, merge, checkMetrics, checkSettings, requestSchema, operatingRule } from './config'
import { declaredRule } from '../../src/operatingRules'
import { visibleConfiguration } from './dashboard'
import { invoke } from './process'
import { access, checkGoogle } from './google'
import { historyReadLimit, runtimeAdvice } from './runtimeHistory'

export type Prepared = {
  id: string
  actor: string
  createdAt: string
  operationId: string
  attempt: number
  request: RequestSpec
  resolved: Resolved
  checks: Review['checks']
  recommendation?: string
  runtimeHistory?: Review['runtimeHistory']
}
export type Inputs = {
  model: Model
  binding: Binding
  profile: Profile
  dataset: Dataset
  pipeline: Pipeline
  settings: Settings
  job: string
}
export function inputs(r: Inputs, id: string, operationId: string, attempt: number) {
  const { model, binding, dataset, pipeline: p, settings: s } = r
  return {
    model: model.id,
    environment: binding.environment,
    task: model.task,
    target: model.target,
    runId: id,
    operationId,
    attempt,
    job: r.job,
    entryPoint: p.entryPoint,
    commit: p.commit,
    templateUri: p.templateUri,
    templateSha256: p.templateSha256,
    trainImage: p.trainImage,
    renderImage: p.renderImage,
    project: s.project,
    region: s.region,
    artifactUri: s.artifactRoot,
    inputManifest: dataset.inputManifest,
    manifestSha256: dataset.manifestSha256,
    resources: { cpu: s.cpu, memory: s.memory },
    budget: s.budget,
    featureSet: s.featureSet,
    ...(s.operatingRule && { operatingRule: s.operatingRule }),
    configUri: [s.configRoot, model.id, binding.environment, id + '.json'].join('/'),
  }
}
export function workerRequest(r: Run) {
  const v = r.resolved
  return {
    ...inputs(v, r.id, r.operationId, r.attempt),
    templateUri: v.template.uri as string,
    templateSha256: v.template.sha256,
    configSha256: v.configSha256,
    configUri: v.configUri,
  }
}
export type RuntimeReview = Pick<
  Resolved,
  'template' | 'config' | 'configUri' | 'configSha256' | 'archiveUri' | 'split' | 'basis'
> & { dataset: Json }
export async function preflight(ctx: Context, a: Principal, body: unknown): Promise<Review> {
  const req = requestSchema.parse(body)
  const { model: m, environment: e } = req
  requireRole(a, m, e, 'contributor')
  const id = 'run-' + uid(),
    operationId = 'op-' + uid()
  const checks: Review['checks'] = []
  let step = 'Routing'
  const passed = (detail: string) => checks.push({ name: step, status: 'verified', detail })
  try {
    const [model, binding] = await Promise.all([
      ctx.store.get<Model>('model', m),
      ctx.store.get<Binding>('binding', bindingId(m, e)),
    ])
    ensure(
      model && binding && binding.model === m && binding.environment === e,
      'Register a model and destination binding in Resources.',
    )
    const profile = await ctx.store.get<Profile>('profile', binding.profile)
    ensure(profile && profile.id === e, 'Missing destination profile.')
    const { settings: s, origins } = merge(profile, binding, req)
    let sourceConfig: Json | undefined
    let sourceLineage: Resolved['sourceLineage']
    let attempt = 1
    if (req.retryOf) {
      const old = await ctx.store.get<Run>('run', req.retryOf)
      ensure(
        old && old.model === m && old.environment === e && ['failed', 'cancelled'].includes(old.execution),
        'Retry requires a failed or cancelled run in this environment.',
      )
      ensure(old.request.sourceRunId === req.sourceRunId, 'Retry must retain the original promotion lineage.')
      attempt = old.attempt + 1
    }
    const dataset = await ctx.store.get<Dataset>('dataset', req.dataset || binding.dataset)
    ensure(
      dataset &&
        dataset.environment === e &&
        dataset.model === m &&
        dataset.task === model.task &&
        dataset.target === model.target,
      'Select an approved dataset for this model, environment and target.',
    )
    let pipeline: Pipeline | null
    if (req.sourceRunId) {
      const source = await ctx.store.get<Run>('run', req.sourceRunId)
      ensure(
        source && source.model === m && can(a, m, source.environment) &&
          source.accepted && source.receipt && source.ingestion === 'verified',
        'Choose an accepted, verified source model.',
      )
      ensure(
        !source.decision?.policy.requireCard || source.card === 'verified',
        'Restore the required source report before requesting retraining.',
      )
      const origin = await ctx.store.get<Profile>('profile', source.environment)
      ensure(origin?.destinations.includes(e), 'This promotion path is not enabled.')
      ensure(
        dataset.fingerprint !== source.resolved.dataset.fingerprint &&
          dataset.inputManifest !== source.resolved.dataset.inputManifest,
        'Destination requires its own publication and assignments.',
      )
      pipeline = source.resolved.pipeline
      sourceConfig = source.resolved.config
      const selection = source.selectionDecision ?? source.decision
      ensure(selection?.eligible, 'The pinned source has no qualified champion decision.')
      sourceLineage = [
        ...(source.resolved.sourceLineage ?? []),
        {
          runId: source.id,
          operationId: source.operationId,
          environment: source.environment,
          modelVersion: source.receipt.selectedModel.id,
          championRevision: source.accepted.revision,
          decisionHash: selection.hash,
          configurationHash: source.resolved.hash,
          recipeCommit: source.resolved.pipeline.commit,
          acceptedAt: source.accepted.at,
        },
      ]
      ensure(!req.pipeline || req.pipeline === pipeline.id, 'Retraining must use the pinned source recipe.')
      ensure(
        !req.overrides?.featureSet || req.overrides.featureSet === source.resolved.settings.featureSet,
        'Keep the approved source feature selection during promotion.',
      )
      s.featureSet = source.resolved.settings.featureSet
      origins.featureSet = 'source recipe'
      ensure(!req.overrides?.operatingRule,
        'Retraining keeps the accepted operating rule. Change the rule in a new source run.')
      if (pipeline.adapter === 'healthpipe-v1' && model.task !== 'regression') {
        const pin = operatingRule.safeParse(declaredRule(model.task, sourceConfig))
        ensure(pin.success, 'The source has no reproducible operating rule. Verify its native configuration.')
        s.operatingRule = pin.data
        origins.operatingRule = 'source recipe'
      }
    } else if (req.pipeline && req.pipeline !== binding.pipeline && !can(a, '*', '*')) {
      // Apply the same visibility boundary as the dashboard and configuration
      // export before using any unbound registry ID or its build credentials.
      const visible = await visibleConfiguration(ctx, a, [req.pipeline])
      pipeline = visible.pipelines.find(p => p.id === req.pipeline) ?? null
      ensure(pipeline, 'Select a pipeline available in your workspace.', 403)
    } else {
      pipeline = await ctx.store.get<Pipeline>('pipeline', req.pipeline ?? binding.pipeline)
    }
    ensure(
      pipeline && pipeline.task === model.task && pipeline.split === dataset.split,
      'Select a pipeline matching the task and split contract.',
    )
    checkSettings(ctx, s, dataset, pipeline)
    checkMetrics(binding, pipeline)
    passed(s.project + ' / ' + s.region + ' · ' + s.runner)
    step = 'Identity and storage'
    const token = await access(ctx, s.evaluator)
    if (token) {
      const accessReport = await checkGoogle(ctx, s, dataset, token)
      passed('Verified submission access, evaluator, regional bucket ownership and private storage. ' +
        (accessReport.customJobs ? 'Vertex task status is available.' : 'Detailed task status requires aiplatform.customJobs.get.'))
      step = 'Vertex metadata store'
      passed(accessReport.metadataStore)
      checks.push({
        name: 'Runtime permissions',
        status: 'not checked',
        detail: 'Vertex validates the runtime identity and image access during submission.',
      })
    } else
      checks.push({
        name: step,
        status: 'not checked',
        detail: 'Local execution. Cloud IAM, billing and quotas are not exercised.',
      })
    step = 'Pipeline and destination inputs'
    const job =
      ctx.mode === 'local'
        ? 'local://' + s.project + '/' + s.region + '/' + id
        : 'projects/' + s.project + '/locations/' + s.region + '/pipelineJobs/' + id
    const base = { model, binding, profile, dataset, pipeline, settings: s, job }
    const args = inputs(base, id, operationId, attempt)
    const result: RuntimeReview =
      pipeline.adapter === 'healthpipe-v1'
        ? await invoke<RuntimeReview>(ctx, 'preflight', args, pipeline, token)
        : await (await import('./legacy')).legacyReview(ctx, base, args, token)
    const { template, config, configUri, configSha256, archiveUri, split, basis } = result
    ensure(
      result.dataset.fingerprint === dataset.fingerprint &&
        result.dataset.rows === dataset.rows &&
        result.dataset.owner === dataset.owner &&
        result.dataset.sensitivity === dataset.sensitivity &&
        result.dataset.dataProject === dataset.dataProject &&
        result.dataset.contractVersion === dataset.contractVersion,
      'Approved destination manifest no longer matches its registered metadata.',
    )
    const chosen = result.dataset.features
    ensure(
      Array.isArray(chosen) &&
        chosen.length > 0 &&
        chosen.every((k) => dataset.features.includes(k)) &&
        (s.featureSet !== 'all' || digest(chosen) === digest(dataset.features)),
      'The pipeline selected features outside the approved ordered feature list.',
    )
    ensure(result.dataset.split === dataset.split, 'Destination split differs from approval.')
    if (pipeline.adapter === 'healthpipe-v1' && model.task !== 'regression') {
      const selected = operatingRule.parse(declaredRule(model.task, config))
      ensure(!s.operatingRule || digest(selected) === digest(s.operatingRule),
        'The compiled recipe did not preserve the requested operating rule.')
      if (!s.operatingRule) {
        s.operatingRule = selected
        origins.operatingRule = 'pipeline default'
      }
    }
    if (sourceConfig)
      for (const key of ['numeric_features', 'categorical_features', 'class_order', 'positive_class',
        'horizon_days', 'thresholds', 'calibration', 'variant', 'interval_alpha']) {
        ensure(
          digest([config[key]]) === digest([sourceConfig[key]]),
          'The approved destination differs from the source recipe in ' + key + '.',
        )
      }
    ensure(
      !model.horizon || model.horizon === basis.horizonDays,
      'Publication horizon differs from this model.',
    )
    ensure(template.cache === false, 'Training cache must be disabled.')
    passed(pipeline.entryPoint + ' · ' + dataset.rows + ' ordered rows · ' + dataset.split)
    const label = (v: string) =>
      v
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '-')
        .slice(0, 63)
    const labels = {
      model: m,
      environment: e,
      owner: label(model.owner),
      run: id,
      operation: operationId,
      cost: s.costCenter,
    }
    const effective = {
      ...base,
      sourceLineage,
      origins,
      catalog: ctx.catalog,
      template,
      config,
      configUri,
      configSha256,
      archiveUri,
      split,
      basis,
      labels,
    }
    safeData(effective)
    const resolved = { ...effective, hash: digest({ effective, request: req, attempt }) }
    step = 'Runtime history'
    const history = await ctx.store.list<Run>('run', { model: m, environment: e, limit: historyReadLimit })
    const advice = runtimeAdvice(resolved, history)
    const prepared: Prepared = {
      id,
      actor: a.id,
      createdAt: now(),
      operationId,
      attempt,
      request: req,
      resolved,
      checks,
      ...advice,
    }
    await ctx.store.transaction((tx) => tx.put('quota', 'review-' + id, prepared, { project: false }))
    return { checks, request: req, runId: id, ready: true, resolved, ...advice }
  } catch (error) {
    checks.push({ name: step, status: 'failed', detail: describe(error) })
    return { checks, request: req, runId: id, ready: false }
  }
}
