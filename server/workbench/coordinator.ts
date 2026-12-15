import { every, type WorkerMonitor } from './monitor'
import type { Store, Transaction } from '../catalog'
import type { Run, Receipt, Binding, Champion, Metrics, Artifact } from '../../src/corporate'
import { now, note, scope, digest, ensure, describe, uid, safeData, all, Problem, type Context } from './core'
import { can, policy, principal, requireRole } from './auth'
import { consume, record, needsHandoffReview, verifySource, type Work } from './commands'
import { workerRequest } from './preflight'
import { access } from './google'
import { localJob, type Observation } from './local'
import { invoke } from './process'
import { contracts } from './schemas'
import { checkSettings } from './config'
import { decide, evidenceHash, sameUtility, type Reference } from './decisions'

type Active = { id: string; limit: number }[]
const quotaId = (r: Run) => 'jobs-' + r.resolved.settings.project + '-' + r.resolved.settings.region
async function reserve(tx: Transaction, r: Run, release = false) {
  const key = quotaId(r)
  const active = ((await tx.get<Active>('quota', key)) ?? []).filter((q) => q.id !== r.id)
  if (!release) {
    const limit = r.resolved.settings.concurrency
    if (active.length >= Math.min(limit, ...active.map((q) => q.limit))) return false
    active.push({ id: r.id, limit })
  }
  tx.put('quota', key, active, { project: false })
  return true
}
function deadline(r: Run) {
  return Date.parse(r.startedAt!) + r.resolved.settings.timeoutSeconds * 1000
}
async function authorizeTraining(ctx: Context, tx: Transaction, w: Work, r: Run) {
  const p = policy(ctx)
  const requester = principal(p, r.actor)
  requireRole(requester, r.model, r.environment, 'contributor')
  requireRole(principal(p, w.actor), r.model, r.environment, 'contributor')
  if (ctx.mode === 'cloud') checkSettings(ctx, r.resolved.settings, r.resolved.dataset, r.resolved.pipeline)
  const b = await tx.get<Binding>('binding', r.resolved.binding.id)
  ensure(
    b && digest(b.policy) === digest(r.resolved.binding.policy),
    'Training policy has changed. Request another review.',
    409,
  )
  await verifySource(tx, r, requester)
  consume(ctx, r, b.policy, 'training')
}

// The managed staging call may outlast a lease, a grant or an approval.
// Revalidate in the transaction that reserves the external request.
export async function beforeSubmit(ctx: Context, tx: Transaction, claim: { w: Work; r: Run }, r: Run) {
  const current = await tx.get<Work>('work', r.id)
  ensure(
    current?.lease &&
      current.lease === claim.w.lease &&
      !current.done &&
      current.kind === 'train' &&
      (current.until ?? 0) > Date.now() &&
      r.execution === 'running' &&
      Date.now() < deadline(r),
    'The worker lease or training deadline expired before submission. Recover this operation.',
    409,
  )
  ensure(
    r.actor === claim.r.actor &&
      r.operationId === claim.r.operationId &&
      r.attempt === claim.r.attempt &&
      digest(r.resolved) === digest(claim.r.resolved) &&
      digest(r.request) === digest(claim.r.request),
    'The accepted training request changed during staging.',
    409,
  )
  await authorizeTraining(ctx, tx, current, r)
}

function applicable(w: Work, r: Run) {
  if (w.kind === 'train') return ['queued', 'running', 'cancel requested'].includes(r.execution)
  if (r.execution !== 'succeeded') return false
  if (w.kind === 'ingest') return r.ingestion !== 'verified' && !r.receipt
  if (w.kind === 'decision') return !r.handoff && (!r.decision || r.evaluation === 'waiting')
  return w.kind === 'repair' && r.repairStatus === 'queued'
}
async function claim(ctx: Context, id: string) {
  const lease = uid()
  return ctx.store.transaction(async (tx) => {
    const w = await tx.get<Work>('work', id)
    if (!w || w.done || w.due > Date.now() || (w.until ?? 0) > Date.now()) return
    const r = await tx.get<Run>('run', id)
    if (!r || !applicable(w, r)) {
      tx.put('work', id, { ...w, done: true }, { project: false })
      return
    }
    if (w.paused) {
      delete w.paused
      w.failures = 0
    }
    if (r.execution === 'running' && Date.now() >= deadline(r)) {
      r.execution = 'cancel requested'
      note(r, 'Orchestration deadline reached. Cancellation requested.')
      record(tx, r, 'deadline')
    }
    if (
      r.execution === 'cancel requested' &&
      !(Date.now() >= deadline(r)) &&
      !can(principal(policy(ctx), w.cancelActor ?? w.actor), r.model, r.environment, 'contributor')
    ) {
      // An explicit cancellation is a delegated mutation too. A trusted deadline
      // remains independently enforceable if that contributor later loses access.
      r.execution = 'running'
      delete w.cancelActor
      r.error = 'Cancellation denied. The requesting contributor no longer has access.'
      note(r, r.error)
      record(tx, r, 'cancellation denied')
      tx.put('work', id, { ...w, due: 0 }, { project: false })
      return
    }
    // A known external job may only be observed, even if it temporarily disappears.
    let submit =
      w.kind === 'train' &&
      r.execution !== 'cancel requested' &&
      !r.jobState?.startsWith('PIPELINE_STATE_') &&
      r.jobState !== 'running'
    if (r.execution === 'queued' || submit) {
      try {
        await authorizeTraining(ctx, tx, w, r)
      } catch (e) {
        // Storage errors are retryable. Never commit an authorization rejection
        // just because a transactional read failed.
        if (!(e instanceof Problem) || e.status >= 500) throw e
        if (r.execution === 'queued') {
          r.execution = 'rejected'
          r.finishedAt = r.observedAt = now()
          r.error = describe(e)
          note(r, r.error)
          record(tx, r, 'denied')
          tx.put('work', id, { ...w, done: true }, { project: false })
          return
        }
        submit = false
      }
    }
    if (r.execution === 'queued') {
      if (!(await reserve(tx, r))) {
        tx.put('work', id, { ...w, due: Date.now() + 1500 }, { project: false })
        return
      }
      r.execution = 'running'
      r.startedAt = now()
      r.observedAt = r.startedAt
      if (ctx.mode === 'cloud')
        r.jobUrl =
          'https://console.cloud.google.com/vertex-ai/locations/' +
          r.resolved.settings.region +
          '/pipelines/runs/' +
          id +
          '?project=' +
          r.resolved.settings.project
      note(r, 'Capacity reserved. Reconciling the external job.')
      record(tx, r, 'reserved')
    }
    w.lease = lease
    w.until = Date.now() + (ctx.mode === 'local' && w.kind === 'train' ? 5000 : 240000)
    tx.put('work', id, w, { project: false })
    return { w, r, submit }
  })
}
function locatedAt(root: string, a: Artifact) {
  return (
    a.uri === root + '/' + a.path &&
    !/[\\?#]/.test(a.path) &&
    !a.path.split('/').some(part => !part || part === '.' || part === '..') &&
    (root.startsWith('gs://') ? /^[1-9]\d*$/.test(a.generation) : a.generation === a.sha256)
  )
}
function validate(r: Run, v: Receipt, stagedConfig?: string) {
  const p = r.resolved
  const parsed = contracts.receipt.safeParse(v)
  ensure(
    parsed.success,
    'The runtime receipt failed contract validation at ' +
      (parsed.error?.issues[0]?.path.join('.') ?? 'receipt') +
      '.',
  )
  ensure(
    v.producer === (p.pipeline.adapter === 'legacy-v1' ? 'model-lifecycle' : 'healthpipe'),
    'Unexpected training receipt producer.',
  )
  ensure(
    v.schemaVersion === 1 &&
      v.adapter === p.pipeline.adapter &&
      v.operationId === r.operationId &&
      v.attempt === r.attempt &&
      v.model === r.model &&
      v.environment === r.environment &&
      v.runId === r.id &&
      v.job === p.job,
    'Producer receipt does not identify this submitted attempt.',
  )
  ensure(
    v.archiveUri === p.archiveUri &&
      v.template.sha256 === p.template.sha256 &&
      v.configSha256 === p.configSha256 &&
      v.target === p.model.target &&
      v.task === p.model.task &&
      v.basis.id === p.basis.id,
    'Archive, configuration, target, or evaluation identity changed.',
  )
  const publication = v.dataset as { fingerprint?: string; inputManifest?: string; manifestSha256?: string }
  ensure(
    publication.fingerprint === p.dataset.fingerprint &&
      publication.inputManifest === p.dataset.inputManifest &&
      publication.manifestSha256 === p.dataset.manifestSha256 &&
      digest(p.basis) === digest(v.basis) &&
      digest(p.split) === digest(v.split) &&
      digest(p.config) === digest(v.config) &&
      digest(p.template) === digest(v.template),
    'Receipt does not match the reviewed dataset, split, template or effective configuration.',
  )
  ensure(
    v.configUri === (stagedConfig ?? p.configUri) &&
      (v.configUri === p.configUri ||
        (typeof v.configUri === 'string' &&
        p.configUri.startsWith('gs://') &&
        v.configUri.startsWith(p.configUri + '#') &&
        /^[1-9]\d*$/.test(v.configUri.slice(p.configUri.length + 1)))),
    'Receipt configuration location differs.',
  )
  ensure(
    v.parity === true &&
      v.selectedModel.id &&
      v.artifacts.length &&
      new Set(v.artifacts.map(a=>a.path)).size === v.artifacts.length &&
      v.artifacts.every((a) => locatedAt(p.archiveUri, a)),
    'The selected bundle or inventory failed verification.',
  )
  const inventory = new Set(v.artifacts.map(a=>digest(a)))
  ensure(!v.card || (v.card.kind === 'card' && inventory.has(digest(v.card))), 'Unregistered card reference.')
  if (v.adapter === 'healthpipe-v1') {
    const runtime = v.runtime as Record<string, Artifact>
    for (const field of ['manifest', 'estimator', 'fixture', 'expectedOutput']) {
      ensure(runtime[field] && inventory.has(digest(runtime[field])), 'Unregistered inference artifact.')
    }
  }
  safeData(v)
}
function register(tx: Transaction, r: Run, v: Receipt) {
  const readiness = (v.completion as { canonicalCard?: string } | undefined)?.canonicalCard
  r.receipt = v
  r.ingestion = 'verified'
  r.card = !v.card
    ? 'missing'
    : readiness === 'malformed' || readiness === 'oversized'
      ? readiness
      : 'verified'
  delete r.error
  const meta = { ...scope(r), actor: 'worker', action: 'verify' }
  tx.put(
    'version',
    r.id,
    { runId: r.id, selectedModel: v.selectedModel, runtime: v.runtime, recipe: r.resolved.pipeline },
    meta,
  )
  tx.put('artifact', r.id, { runId: r.id, artifacts: v.artifacts }, meta)
  tx.put('evaluation', r.id, { runId: r.id, basis: v.basis, split: v.split }, meta)
  tx.put(
    'metric',
    r.id,
    {
      runId: r.id,
      basis: v.basis,
      metrics: v.metrics,
      internal: v.internal,
      dummy: v.dummy,
      undefinedReasons: v.undefinedReasons,
      uncertainty: v.uncertainty,
    },
    meta,
  )
  note(r, 'Archive verified. Frozen bundle replay matched its fixture.')
}
async function evaluate(ctx: Context, r: Run) {
  const store = ctx.store,
    id = r.resolved.binding.id
  const [champion, b, existing] = await Promise.all([
    store.get<Champion>('champion', id),
    store.get<Binding>('binding', id),
    all<Run>(store, 'run', scope(r)),
  ])
  ensure(b && r.receipt && r.ingestion === 'verified', 'Binding or candidate evidence unavailable.')
  const ref = (run: Run): Reference => ({
    id: run.id,
    date: run.receipt!.finishedAt,
    basisId: run.receipt!.basis.id,
    metrics: run.receipt!.metrics,
  })
  const prior = existing
    .filter(
      (v) =>
        v.id !== r.id &&
        v.environment === r.environment &&
        v.model === r.model &&
        v.ingestion === 'verified' &&
        v.receipt &&
        !!v.finishedAt &&
        !!r.finishedAt &&
        (v.finishedAt < r.finishedAt || (v.finishedAt === r.finishedAt && v.id.localeCompare(r.id) < 0)),
    )
    .sort((x, y) => y.finishedAt!.localeCompare(x.finishedAt!) || y.id.localeCompare(x.id))
  const previous =
    prior.find(
      (v) => v.receipt!.basis.id === r.receipt!.basis.id && v.receipt!.metrics[b.policy.metric] != null &&
        sameUtility(b.policy.metric, r.receipt!.metrics, v.receipt!.metrics),
    ) ?? prior[0]
  // A post-acceptance policy review measures the accepted candidate against its
  // original incumbent. Never manufacture an improvement by scoring it against itself.
  const selected = r.selectionDecision
  const historicalId = selected?.comparisons.find((c) => c.kind === 'champion')?.baselineId
  const baseline = selected
    ? historicalId
      ? { ...champion!, runId: historicalId, revision: selected.incumbentRevision }
      : null
    : champion
  if (selected) ensure(champion?.runId === r.id, 'A newer champion supersedes this handoff.', 409)
  const current = baseline && (await store.get<Run>('run', baseline.runId))
  ensure(!current || (current.environment === r.environment && current.model === r.model &&
    current.ingestion === 'verified' && current.execution === 'succeeded'), 'Incumbent is outside the verified destination.')
  let incumbent = current?.receipt ? ref(current) : undefined
  let replay
  if (incumbent && incumbent.basisId !== r.receipt.basis.id && current?.receipt) {
    const token = await access(ctx, r.resolved.settings.evaluator)
    ensure(
      current.resolved.pipeline.adapter === 'healthpipe-v1' &&
        r.resolved.pipeline.adapter === 'healthpipe-v1',
      'No compatible cross-runtime evaluator. Comparison is blocked.',
    )
    replay = await invoke<{
      metrics: Metrics
      basis: { id: string }
      runId: string
      evaluatedRunId: string
      evaluatedModelId: string
      runtime: Artifact
      configSha256: string
      artifact: Artifact
      parity: boolean
    }>(
      ctx,
      'evaluate',
      { ...workerRequest(r), receipt: current.receipt, evaluationRoot: r.resolved.settings.evaluationRoot },
      r.resolved.pipeline,
      token,
    )
    const destination = [r.resolved.settings.evaluationRoot.replace(/\/+$/, ''), r.model, r.environment, r.id, incumbent.id].join('/')
    const runtime = current.receipt.runtime as { manifest: Artifact }
    ensure(
      replay.runId === r.id && replay.evaluatedRunId === incumbent.id &&
        replay.evaluatedModelId === current.receipt.selectedModel.id &&
        replay.configSha256 === r.resolved.configSha256 &&
        digest(replay.basis) === digest(r.receipt.basis) &&
        digest(replay.runtime) === digest(runtime.manifest) &&
        contracts.artifact.safeParse(replay.artifact).success &&
        locatedAt(destination, replay.artifact) && replay.parity === true,
      'Re-evaluation does not match the approved basis.',
    )
    incumbent = { ...incumbent, basisId: replay.basis.id, metrics: replay.metrics, reevaluated: true }
  }
  const decision = decide(r, b, baseline, incumbent, previous ? ref(previous) : undefined)
  if (selected)
    decision.hash = digest({ decision: decision.hash, original: selected.hash, accepted: r.accepted })
  return { decision, replay, champion }
}
type Claim = NonNullable<Awaited<ReturnType<typeof claim>>>
async function save(
  store: Store,
  { w }: Claim,
  work: (tx: Transaction, run: Run, task: Work) => Promise<void>,
) {
  return store.transaction(async (tx) => {
    const task = await tx.get<Work>('work', w.id)
    const run = await tx.get<Run>('run', w.id)
    if (!task || task.done || !run || task.lease !== w.lease) return
    delete task.until
    delete task.lease
    const before = digest(run)
    await work(tx, run, task)
    tx.put('work', w.id, task, { project: false })
    if (digest(run) !== before) record(tx, run, w.kind)
    return task.done || task.paused
  })
}
async function observe(ctx: Context, c: Claim, result: Observation) {
  ensure(
    ['running', 'succeeded', 'failed', 'cancelled'].includes(result.state),
    'Unknown external job state.',
    409,
  )
  await save(ctx.store, c, async (tx, r, w) => {
    if (r.execution !== 'running' && r.execution !== 'cancel requested') {
      w.done = true
      return
    }
    w.failures = 0
    if (
      result.jobState !== r.jobState ||
      (result.steps && digest(result.steps) !== digest(r.steps ?? [])) ||
      Date.now() - Date.parse(r.observedAt) > 30000 ||
      result.state !== 'running'
    )
      r.observedAt = now()
    if (result.steps?.length) {
      for (const step of result.steps) {
        const prior = r.steps?.find(t => t.task === step.task)
        if (prior?.state !== step.state || step.computeState && step.computeState !== prior?.computeState)
          note(r, step.task + ' · ' + step.state + (step.computeState ? ' · ' + step.computeState : ''))
      }
      r.steps = result.steps
    }
    r.jobState = result.jobState
    if (result.state === 'running') {
      w.due = Date.now() + (ctx.mode === 'local' ? 650 : 12000)
      if (r.execution === 'running' && Number.isFinite(deadline(r))) w.due = Math.min(w.due, deadline(r))
      if (r.execution === 'cancel requested' && c.r.execution === 'running') w.due = 0
      delete r.error
      return
    }
    await reserve(tx, r, true)
    r.finishedAt = now()
    r.execution = result.state
    // Terminating the local trainer can leave its stdout empty. A confirmed
    // cancellation explains the absent receipt and is not a verification error.
    r.error = result.state === 'cancelled' ? undefined : result.error
    note(r, 'Execution ' + result.state + '.')
    if (result.state !== 'succeeded') {
      w.done = true
      return
    }
    r.ingestion = 'pending'
    if (result.trainer)
      tx.put(
        'quota',
        'trainer-' + r.id,
        { trainer: result.trainer, configUri: result.configUri, renderer: result.renderer },
        { project: false },
      )
    w.kind = 'ingest'
    w.due = 0
    if (result.receipt) {
      try {
        validate(r, result.receipt)
      } catch (e) {
        r.error = describe(e)
        return
      }
      register(tx, r, result.receipt)
      w.kind = 'decision'
    }
  })
}
async function step(ctx: Context, c: Claim) {
  const { w, r } = c,
    p = r.resolved
  if (w.kind === 'train') {
    const result =
      ctx.mode === 'local'
        ? await localJob(ctx, r, c.submit)
        : await (
            await import('./vertex')
          ).managed(ctx, r, c.submit, (tx, live) => beforeSubmit(ctx, tx, c, live))
    await observe(ctx, c, result)
    return
  }
  // A newly authorized operator can recover a completed run after the original
  // requester leaves. Training itself still requires the original requester.
  requireRole(principal(policy(ctx), w.actor), r.model, r.environment, 'contributor')
  if (ctx.mode === 'cloud') checkSettings(ctx, p.settings, p.dataset, p.pipeline)
  if (w.kind === 'decision') {
    const { decision, replay, champion } = await evaluate(ctx, r)
    await save(ctx.store, c, async (tx, run, work) => {
      const b = await tx.get<Binding>('binding', p.binding.id)
      ensure(
        b &&
          digest(b.policy) === digest(decision.policy) &&
          digest(await tx.get('champion', b.id)) === digest(champion) &&
          run.card === r.card,
        'Decision context changed during measurement.',
        409,
      )
      const meta = { ...scope(run), action: 'measure' }
      if (replay) tx.put('evaluation', r.id + '-' + replay.evaluatedRunId, replay, meta)
      run.decision = decision
      const blocked =
        (decision.incumbentRevision > 0 && !decision.comparisons[0].comparable) ||
        decision.comparisons[0].candidate === null
      run.evaluation = blocked ? 'blocked' : decision.eligible ? 'eligible' : 'ineligible'
      if (decision.eligible) {
        if (run.accepted && needsHandoffReview(run, decision.policy)) run.pendingGate = 'handoff'
        else if (!run.accepted && decision.policy.approvals.includes('acceptance'))
          run.pendingGate = 'acceptance'
      }
      tx.put('comparison', run.id, { runId: r.id, basis: r.receipt!.basis, ...decision }, meta)
      note(run, 'Comparison ' + run.evaluation + '.')
      delete run.error
      work.done = true
    })
    return
  }
  const token = await access(ctx, p.settings.evaluator)
  if (w.kind === 'ingest') {
    const trainer = await ctx.store.get<{configUri?: string}>('quota', 'trainer-' + r.id)
    const v =
      p.pipeline.adapter === 'legacy-v1'
        ? await (await import('./legacy')).legacyIngest(ctx, r, trainer, token)
        : await invoke<Receipt>(ctx, 'ingest', { ...workerRequest(r), ...trainer }, p.pipeline, token)
    await save(ctx.store, c, async (tx, run, task) => {
      validate(run, v, trainer?.configUri)
      register(tx, run, v)
      task.failures = 0
      task.kind = 'decision'
      task.due = 0
    })
  } else {
    const repair = await invoke<{ artifact: Artifact; source: Artifact }>(
      ctx,
      'repair',
      { ...workerRequest(r), repairId: w.repairId, receipt: r.receipt },
      p.pipeline,
      token,
    )
    contracts.artifact.parse(repair.artifact)
    ensure(
      repair.artifact.kind === 'card' &&
        repair.artifact.uri === p.archiveUri + '/repairs/' + w.repairId + '/model_card.html' &&
        r.receipt?.artifacts.some((a) => a.path === 'executed.ipynb' && digest(a) === digest(repair.source)),
      'Unexpected repair output or source notebook.',
    )
    await save(ctx.store, c, async (tx, run, task) => {
      if (run.repair) (run.priorRepairs ??= []).push(run.repair)
      run.repair = repair.artifact
      run.card = 'verified'
      run.repairStatus = 'ready'
      delete run.repairError
      tx.put(
        'artifact',
        run.id + '-' + w.repairId,
        { ...repair, artifacts: [repair.artifact], runId: r.id },
        { ...scope(run), actor: w.actor, action: 'repair' },
      )
      note(run, 'Rendered a new card from the pinned executed notebook.')
      if (run.accepted) {
        // Preserve the original selection evidence. A new report requires new handoff review.
        if (run.decision && !run.handoff) {
          run.selectionDecision ??= run.decision
          const revised = {
            ...run.decision,
            evidenceHash: evidenceHash(run),
            hash: digest({
              decision: run.decision.hash,
              card: repair.artifact,
              revision: run.accepted.revision,
            }),
          }
          run.decision = revised
          if (needsHandoffReview(run, run.decision.policy)) run.pendingGate = 'handoff'
        }
        task.done = true
      } else {
        delete run.pendingGate
        delete run.decision
        run.evaluation = 'waiting'
        task.failures = 0
        task.kind = 'decision'
        task.due = 0
      }
    })
  }
}
export async function tick(ctx: Context, id: string, monitor?: WorkerMonitor) {
  const c = await claim(ctx, id)
  if (!c) return
  try {
    await step(ctx, c)
    monitor?.task(id, false)
  } catch (e) {
    const paused = await save(ctx.store, c, async (_tx, r, w) => {
      if (w.kind === 'train' && c.r.execution === 'running' && r.execution === 'cancel requested') {
        w.due = 0
        w.failures = 0
        return
      }
      w.failures++
      w.due = Date.now() + Math.min(60000, 1000 * 2 ** w.failures) * (0.8 + Math.random() * 0.4)
      const expire = deadline(r)
      const timed =
        w.kind === 'train' &&
        Number.isFinite(expire) &&
        (r.execution === 'running' || (r.execution === 'cancel requested' && Date.now() < expire))
      if (timed) w.due = Math.min(w.due, expire)
      const denied = e instanceof Problem && e.status === 403
      if (w.failures > r.resolved.settings.retries || denied) {
        if (timed) {
          // Pause observation retries, never the accepted orchestration deadline.
          w.paused = true
          w.due = expire
        } else w.done = true
        if (w.kind === 'ingest') r.ingestion = 'failed'
        if (w.kind === 'repair') {
          r.repairStatus = 'failed'
          r.repairError = describe(e)
          note(r, 'Report repair paused. ' + r.repairError)
          return
        }
        if (w.kind === 'decision') r.evaluation = 'blocked'
        r.error = describe(e)
        note(r, 'Coordination paused. ' + r.error)
      }
    })
    // A retried transaction or expired lease cannot emit an uncommitted incident.
    if (paused) monitor?.task(id, true)
  }
}
export async function coordinate(ctx: Context, signal: AbortSignal, monitor: WorkerMonitor) {
  const busy = new Set<Promise<void>>(),
    ids = new Set<string>()
  await every(signal, ctx.mode === 'local' ? 250 : 3000, () =>
    monitor.observe('scheduler', async () => {
      for (const id of await ctx.store.due(Date.now(), 50)) {
        if (signal.aborted || busy.size >= 12) break
        if (ids.has(id)) continue
        ids.add(id)
        const task = tick(ctx, id, monitor)
          .catch(() => monitor.task(id, true))
          .finally(() => {
            ids.delete(id)
            busy.delete(task)
          })
        busy.add(task)
      }
    }),
  )
  await Promise.allSettled(busy)
}
