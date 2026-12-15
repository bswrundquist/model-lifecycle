import { ensure, type Context } from './core'
import type { Run, Receipt, Json } from '../../src/corporate'
import { inputs, workerRequest, type RuntimeReview, type Inputs } from './preflight'
import { invoke } from './process'
import { policy } from './auth'
function data(ctx: Context, base: Inputs) {
  const { settings: s, dataset: d } = base
  const dataRoot = policy(ctx).resources.find(
    (v) =>
      v.environment === d.environment &&
      v.project === s.project &&
      d.inputManifest.startsWith(v.dataRoot + '/'),
  )?.dataRoot
  return { registration: d, dataRoot }
}
export function legacyReview(ctx: Context, base: Inputs, args: ReturnType<typeof inputs>, token?: string) {
  const p = base.pipeline
  ensure(
    p.task === 'binary' && p.split === 'patient_time' && base.binding.policy.metric === 'roc_auc',
    'Legacy supports binary patient_time with ROC AUC only.',
  )
  ensure(
    !base.binding.policy.requireCard,
    'Legacy challenger outputs have no HTML card. Choose a card-producing pipeline or a compatible policy.',
  )
  ensure(
    base.settings.featureSet === 'all' && base.settings.budget === 1,
    'Legacy requires its complete numeric feature list and one fit.',
  )
  if (ctx.mode === 'local')
    ensure(
      p.entryPoint === 'model-lifecycle-smoke' && !p.templateUri,
      'Local legacy adapter runs the pinned bundled smoke graph only.',
    )
  else
    ensure(
      p.templateUri?.startsWith('gs://') && p.templateSha256 && p.templateUri.match(/#\d+$/),
      'Require an immutable legacy KFP template and digest.',
    )
  return invoke<RuntimeReview>(ctx, 'preflight', { ...args, ...data(ctx, base) }, p, token)
}
export function legacyStage(ctx: Context, r: Run, token?: string) {
  return invoke<{ templateSpec: Json; parameters: Json; configUri: string }>(
    ctx,
    'stage',
    { ...workerRequest(r), ...data(ctx, r.resolved) },
    r.resolved.pipeline,
    token,
  )
}
export function legacyIngest(ctx: Context, r: Run, trainer: object | null, token?: string) {
  return invoke<Receipt>(
    ctx,
    'ingest',
    { ...workerRequest(r), ...data(ctx, r.resolved), ...trainer },
    r.resolved.pipeline,
    token,
  )
}
