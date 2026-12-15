import { z } from 'zod'
import type { Binding, Dataset, Pipeline, Profile } from '../../src/corporate'
import { requireRole, type Principal } from './auth'
import { bindingId, checkSettings, merge } from './config'
import { ensure, now, safeData, uid, type Context } from './core'
import { access } from './google'
import { invoke } from './process'
import { contracts } from './schemas'

// Accept only a registered dataset revision. The browser cannot select a bucket,
// credentials, object URI, worker revision or arbitrary source catalogue.
export async function inspectSource(ctx: Context, actor: Principal, body: unknown) {
  const q = z
    .strictObject({
      model: z.string().min(1).max(64),
      environment: z.string().min(1).max(64),
      id: z.string().min(1).max(256),
      revision: z.number().int().nonnegative(),
    })
    .parse(body)
  const scope = { model: q.model, environment: q.environment }
  requireRole(actor, q.model, q.environment)
  const [d, binding] = await Promise.all([
    ctx.store.get<Dataset>('dataset', q.id),
    ctx.store.get<Binding>('binding', bindingId(q.model, q.environment)),
  ])
  ensure(d && d.model === q.model && d.environment === q.environment, 'Publication unavailable.', 404)
  ensure(d.revision === q.revision, 'Publication changed. Refresh the catalog before inspecting it.', 409)
  ensure(binding, 'Configure a destination binding before inspecting the source.')
  const profile = await ctx.store.get<Profile>('profile', binding.profile)
  const pipeline = await ctx.store.get<Pipeline>('pipeline', binding.pipeline)
  ensure(
    profile && profile.id === d.environment && pipeline && pipeline.task === d.task,
    'Check this model’s destination profile and pipeline.',
  )
  ensure(
    pipeline.adapter === 'healthpipe-v1' && d.contractVersion === 'lifecycle-publication/v1',
    'This producer provides source evidence through the run’s evaluation record.',
  )
  const { settings } = merge(profile, binding, scope)
  checkSettings(ctx, settings, d, pipeline)
  const token = await access(ctx, settings.evaluator)
  const result = await invoke(
    ctx,
    'source',
    {
      ...scope,
      target: d.target,
      task: d.task,
      inputManifest: d.inputManifest,
      manifestSha256: d.manifestSha256,
      fingerprint: d.fingerprint,
      dataProject: d.dataProject,
      commit: pipeline.commit,
      project: settings.project,
      rows: d.rows,
      owner: d.owner,
      sensitivity: d.sensitivity,
      split: d.split,
      features: d.features,
    },
    pipeline,
    token,
  )
  safeData(result)
  const at = now()
  const manifest = contracts['source-manifest'].shape.value.shape.manifest.parse({ ...result, at })
  await ctx.store.transaction((tx) =>
    tx.put(
      'audit',
      uid(),
      { id: d.id, revision: d.revision, at },
      { ...scope, actor: actor.id, action: 'inspect-source' },
    ),
  )
  return manifest
}
