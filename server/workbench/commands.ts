import { checkArtifact } from './artifacts'
import type { Transaction } from '../catalog'
import type {
  Approval,
  Binding,
  Champion,
  Command,
  Gate,
  Json,
  Policy,
  Profile,
  Run,
} from '../../src/corporate'
import type { Prepared } from './preflight'
import { bindingId, commandSchema, verifyRevisions } from './config'
import { policy, principal, requireRole, type Principal } from './auth'
import { digest, ensure, now, note, scope, safeData, uid, type Context } from './core'
import { evidenceHash } from './decisions'
import { contracts } from './schemas'
export type Work = {
  id: string
  kind: 'train' | 'ingest' | 'decision' | 'repair'
  actor: string
  due: number
  failures: number
  lease?: string
  until?: number
  done?: boolean
  paused?: boolean
  cancelActor?: string
  repairId?: string
}
export function enqueue(tx: Transaction, r: Run, kind: Work['kind'], actor: string) {
  const work: Work = { id: r.id, kind, actor, due: Date.now(), failures: 0 }
  if (kind === 'repair') work.repairId = 'repair-' + uid()
  tx.put('work', r.id, work, { project: false })
}
export function record(tx: Transaction, r: Run, action: string, actor = 'worker') {
  const meta = { ...scope(r), actor, action }
  tx.put('run', r.id, r, meta)
  const status = {
    id: r.id,
    operationId: r.operationId,
    attempt: r.attempt,
    requested: r.createdAt,
    started: r.startedAt,
    finished: r.finishedAt,
    execution: r.execution,
    ingestion: r.ingestion,
    evaluation: r.evaluation,
    job: r.resolved.job,
    jobState: r.jobState,
    accepted: r.accepted?.revision ?? null,
  }
  tx.put('attempt', r.operationId, status, meta)
  if (r.request.sourceRunId)
    tx.put(
      'promotion',
      r.operationId,
      {
        ...status,
        sourceRunId: r.request.sourceRunId,
        destination: r.environment,
        configHash: r.resolved.hash,
      },
      meta,
    )
}
export async function decisionContext(tx: Transaction, r: Run, after = false) {
  ensure(r.repairStatus !== 'queued', 'Wait for the report repair before making another decision.', 409)
  const b = await tx.get<Binding>('binding', r.resolved.binding.id)
  const incumbent = await tx.get<Champion>('champion', r.resolved.binding.id)
  const d = r.decision
  ensure(
    b && d && digest(b.policy) === digest(d.policy),
    'Policy changed. Reconcile this decision before proceeding.',
    409,
  )
  const evidence = 'evidenceHash' in d ? d.evidenceHash : undefined
  const baseline = d.comparisons?.find((comparison) => comparison.kind === 'champion')
  ensure(
    r.execution === 'succeeded' &&
      r.ingestion === 'verified' &&
      r.receipt?.runId === r.id &&
      d.eligible &&
      (evidence === undefined || evidence === evidenceHash(r)) &&
      (!baseline ||
        (baseline.basisId === r.receipt.basis.id &&
          baseline.candidate === r.receipt.metrics[d.policy.metric])),
    'Candidate evidence changed. Reconcile before proceeding.',
    409,
  )
  ensure(
    after
      ? incumbent?.runId === r.id && digest(incumbent) === digest(r.accepted ?? null)
      : (incumbent?.revision ?? 0) === d.incumbentRevision &&
          (!baseline || baseline.baselineId === incumbent?.runId),
    'Champion changed. Reconcile against the current revision.',
    409,
  )
  ensure(!b.policy.requireCard || r.card === 'verified', 'Verify or repair the model card first.', 409)
  return b.policy
}
function approvalContext(r: Run, gate: Gate) {
  return gate === 'training' ? r.resolved.hash : r.decision?.hash
}
export function needsHandoffReview(r: Run, p: Policy) {
  return (
    p.approvals.includes('handoff') ||
    (!!r.selectionDecision &&
      digest(r.selectionDecision.policy) !== digest(p) &&
      p.approvals.includes('acceptance'))
  )
}
export function consume(ctx: Context, r: Run, p: Policy, gate: Gate) {
  if (gate === 'handoff' ? !needsHandoffReview(r, p) : !p.approvals.includes(gate)) return
  const approval = r.approvals.findLast((v) => v.gate === gate && v.context === approvalContext(r, gate))
  ensure(approval?.approved, 'A current ' + gate + ' approval is required.', 409)
  requireRole(principal(policy(ctx), approval.actor), r.model, r.environment, p.approverRole)
  ensure(!p.separateDuties || approval.actor !== r.actor, 'A separate reviewer is required.', 403)
}
// Recheck the approved source and route at consumption without requiring the
// source to remain incumbent or accessing its patient data or fitted bundle.
export async function verifySource(
  tx: Transaction,
  review: Pick<Prepared, 'request' | 'resolved'>,
  a: Principal,
) {
  const { model, environment, sourceRunId } = review.request
  if (sourceRunId) {
    const src = await tx.get<Run>('run', sourceRunId)
    ensure(
      src?.accepted && src.receipt && src.model === model && src.ingestion === 'verified',
      'Source acceptance is missing.',
      409,
    )
    requireRole(a, model, src.environment)
    ensure(
      !src.decision?.policy.requireCard || src.card === 'verified',
      'The required source report is no longer verified.',
      409,
    )
    const ancestor = review.resolved.sourceLineage?.at(-1)
    ensure(
      ancestor?.runId === src.id &&
        ancestor.environment === src.environment &&
        ancestor.operationId === src.operationId &&
        ancestor.modelVersion === src.receipt.selectedModel.id &&
        ancestor.recipeCommit === src.resolved.pipeline.commit &&
        ancestor.configurationHash === src.resolved.hash &&
        ancestor.championRevision === src.accepted.revision &&
        ancestor.decisionHash === (src.selectionDecision ?? src.decision)?.hash,
      'Source selection differs from the reviewed lineage.',
      409,
    )
    const path = await tx.get<Profile>('profile', src.environment)
    ensure(path?.destinations.includes(environment), 'Promotion path was changed.', 409)
    ensure(
      digest(src.resolved.pipeline) === digest(review.resolved.pipeline),
      'Pinned source recipe changed.',
      409,
    )
  }
}
async function launch(tx: Transaction, cmd: Command, a: Principal, existing: Run | null) {
  const review = await tx.get<Prepared>('quota', 'review-' + cmd.runId)
  ensure(
    review &&
      review.id === cmd.runId &&
      review.actor === a.id &&
      review.resolved.hash === cmd.hash &&
      digest(review.request) === digest(cmd.request ?? {}),
    'Request differs from preflight. Review it again.',
    409,
  )
  const { model, environment } = review.request
  requireRole(a, model, environment, 'contributor')
  if (existing) {
    ensure(
      existing.operationId === review.operationId &&
        existing.resolved.hash === cmd.hash &&
        existing.actor === a.id &&
        existing.model === model &&
        existing.environment === environment,
      'Run identity conflicts with another accepted request.',
      409,
    )
    return existing
  }
  await verifySource(tx, review, a)
  const approval = review.resolved.binding.policy.approvals.includes('training')
  const at = now()
  const r: Run = {
    ...review,
    model,
    environment,
    execution: approval ? 'approval pending' : 'queued',
    ingestion: 'waiting',
    evaluation: 'waiting',
    card: 'waiting',
    createdAt: at,
    observedAt: at,
    timeline: [],
    approvals: [],
    pendingGate: approval ? 'training' : undefined,
  }
  await verifyRevisions(tx, r)
  note(r, approval ? 'Awaiting authorization to train.' : 'Training requested and queued.')
  if (!approval) enqueue(tx, r, 'train', a.id)
  return r
}
function approve(r: Run, cmd: Command, a: Principal, p: Policy, tx: Transaction, ctx: Context) {
  const gate = r.pendingGate
  ensure(
    gate && gate === cmd.gate && cmd.hash === approvalContext(r, gate),
    'Review context changed. Reload the candidate.',
    409,
  )
  requireRole(a, r.model, r.environment, p.approverRole)
  ensure(!p.separateDuties || a.id !== r.actor, 'The requester cannot approve this decision.', 403)
  ensure(cmd.reason, 'A review reason is required.')
  const reason = policy(ctx).allowComments
    ? cmd.reason
    : cmd.action === 'approve'
      ? 'Approved by policy reviewer'
      : 'Rejected by policy reviewer'
  const role = a.roles.find(
    (g) =>
      (g.model === r.model || g.model === '*') &&
      (g.environment === r.environment || g.environment === '*') &&
      [p.approverRole, 'administrator'].includes(g.role),
  )!.role
  const approval: Approval = {
    gate,
    actor: a.id,
    at: now(),
    approved: cmd.action === 'approve',
    role,
    reason,
    context: cmd.hash!,
  }
  r.approvals.push(approval)
  tx.put(
    'approval',
    r.id + '-' + r.approvals.length,
    { ...approval, runId: r.id },
    { ...scope(r), actor: a.id, action: cmd.action },
  )
  delete r.pendingGate
  if (gate === 'training') {
    r.execution = approval.approved ? 'queued' : 'rejected'
    if (approval.approved) enqueue(tx, r, 'train', r.actor)
  }
  note(r, gate + ' ' + (approval.approved ? 'approved' : 'rejected') + ' by ' + a.id + '.')
}
function issue(r: Run, actor: string) {
  const receipt = r.receipt!
  const payload = {
    schemaVersion: 1,
    exportType: 'handoff',
    id: 'handoff-' + r.id,
    createdAt: now(),
    issuer: actor,
    model: r.model,
    environment: r.environment,
    runId: r.id,
    operationId: r.operationId,
    lineage: r.request,
    configuration: r.resolved,
    receipt,
    card: r.repair ?? receipt.card,
    selectionDecision: r.selectionDecision,
    decision: r.decision,
    approvals: r.approvals,
    champion: r.accepted,
  }
  const handoff = { ...payload, digest: digest(payload) }
  ensure(
    contracts.handoff.safeParse(handoff).success,
    'Incomplete evidence. Reconcile before issuing a handoff.',
    409,
  )
  return handoff
}
async function update(tx: Transaction, ctx: Context, cmd: Command, a: Principal) {
  const r = await tx.get<Run>('run', cmd.runId)
  ensure(r, 'Run not found.', 404)
  requireRole(a, r.model, r.environment)
  const { action } = cmd
  const training = action === 'approve' || action === 'reject'
  if (!training) requireRole(a, r.model, r.environment, 'contributor')
  const meta = { ...scope(r), actor: a.id, action }
  if (training) {
    ensure(r.pendingGate, 'No review pending.', 409)
    const p =
      r.pendingGate === 'training'
        ? r.resolved.binding.policy
        : await decisionContext(tx, r, r.pendingGate === 'handoff')
    if (r.pendingGate !== 'training')
      ensure(r.evaluation === 'eligible', 'Re-evaluation must finish before approval.', 409)
    if (r.pendingGate === 'training') {
      ensure(r.execution === 'approval pending', 'This training request is no longer pending.', 409)
      const current = await tx.get<Binding>('binding', r.resolved.binding.id)
      ensure(
        current && digest(current.policy) === digest(p),
        'Training policy changed. Submit a new review.',
        409,
      )
    }
    approve(r, cmd, a, p, tx, ctx)
  } else if (action === 'accept' || action === 'handoff') {
    ensure(
      r.receipt &&
        r.evaluation === 'eligible' &&
        r.decision?.eligible &&
        r.decision.hash === cmd.hash &&
        !r.pendingGate,
      'A verified eligible decision and current review are required.',
      409,
    )
    const p = await decisionContext(tx, r, action === 'handoff')
    if (action === 'accept') {
      ensure(
        !r.accepted && cmd.expectedRevision === r.decision.incumbentRevision,
        'Expected champion revision differs.',
        409,
      )
      consume(ctx, r, p, 'acceptance')
      r.accepted = {
        id: bindingId(r.model, r.environment),
        ...scope(r),
        at: now(),
        runId: r.id,
        revision: cmd.expectedRevision + 1,
        actor: a.id,
      }
      tx.put('champion', r.accepted.id, r.accepted, meta)
      if (needsHandoffReview(r, p)) r.pendingGate = 'handoff'
      note(r, 'Accepted as champion revision ' + r.accepted.revision + '.')
    } else {
      ensure(r.accepted && !r.handoff, 'Handoff is already issued or acceptance is missing.', 409)
      consume(ctx, r, p, 'handoff')
      const handoff = issue(r, a.id)
      r.handoff = handoff
      tx.put('handoff', handoff.id, handoff, meta)
      note(r, 'Handoff created.')
    }
  } else if (action === 'cancel') {
    ensure(
      ['queued', 'approval pending', 'running', 'cancel requested'].includes(r.execution),
      'Execution already ended.',
      409,
    )
    const work = await tx.get<Work>('work', r.id)
    if (r.execution === 'queued' || r.execution === 'approval pending') {
      r.execution = 'cancelled'
      r.finishedAt = now()
      r.observedAt = r.finishedAt
      delete r.pendingGate
      if (work) tx.put('work', r.id, { ...work, done: true }, { project: false })
    } else {
      r.execution = 'cancel requested'
      // A paused observer has exhausted its retry budget. Cancellation must
      // wake the same external job even if no subsequent refresh is requested.
      const observer = work && !work.done ? work : { id: r.id, kind: 'train', actor: a.id }
      tx.put(
        'work',
        r.id,
        { ...observer, cancelActor: a.id, due: 0, failures: 0, paused: false },
        { project: false },
      )
    }
    note(
      r,
      r.execution === 'cancelled'
        ? 'Cancelled before submission.'
        : 'Cancellation requested. Waiting for confirmation.',
    )
  } else if (action === 'refresh') {
    const work = await tx.get<Work>('work', r.id)
    if (work && !work.done)
      tx.put(
        'work',
        r.id,
        { ...work, due: 0, failures: work.paused ? 0 : work.failures, paused: false },
        { project: false },
      )
    else if (r.execution === 'succeeded' && r.ingestion !== 'verified') enqueue(tx, r, 'ingest', a.id)
    else if (r.execution === 'running' || r.execution === 'cancel requested')
      tx.put(
        'work',
        r.id,
        { id: r.id, kind: 'train', actor: a.id, cancelActor: work?.cancelActor, due: 0, failures: 0 },
        { project: false },
      )
    else return r
    note(r, 'Requested observation of the existing execution.')
  } else if (action === 'repair' || action === 'reconcile') {
    ensure(r.receipt && r.ingestion === 'verified', 'Verify the original archive first.')
    if (r.accepted && action === 'reconcile') {
      const current = await tx.get<Champion>('champion', r.accepted.id)
      ensure(
        !r.handoff && current?.runId === r.id,
        'Issued and superseded decisions are historical evidence.',
        409,
      )
      r.selectionDecision ??= r.decision
      delete r.pendingGate
      r.evaluation = 'waiting'
    }
    const w = await tx.get<Work>('work', r.id)
    ensure(!w || w.done, 'Existing operation in progress.', 409)
    if (action === 'repair') {
      ensure(
        r.resolved.pipeline.adapter === 'healthpipe-v1' &&
          r.receipt.artifacts.some((a) => a.path === 'executed.ipynb'),
        'There is no verified notebook to render.',
        409,
      )
      r.repairStatus = 'queued'
      delete r.repairError
    } else if (!r.accepted) {
      delete r.pendingGate
      delete r.decision
      r.evaluation = 'waiting'
    }
    enqueue(tx, r, action === 'repair' ? 'repair' : 'decision', a.id)
    note(
      r,
      action === 'repair' ? 'Queued notebook rendering only.' : 'Queued comparison on current evidence.',
    )
  } else throw Error('Invalid command')
  return r
}
export async function command(ctx: Context, a: Principal, body: unknown): Promise<Run> {
  const cmd = commandSchema.parse(body)
  safeData(cmd)
  const key = digest([a.id, cmd.key]),
    hash = digest(cmd)
  let checked: string | undefined
  if (['accept', 'handoff', 'approve'].includes(cmd.action) && !(await ctx.store.get('command', key))) {
    const candidate = await ctx.store.get<Run>('run', cmd.runId)
    if (candidate?.decision?.policy.requireCard) {
      requireRole(
        a,
        candidate.model,
        candidate.environment,
        cmd.action === 'approve' ? candidate.decision.policy.approverRole : 'contributor',
      )
      const pin = candidate.repair ?? candidate.receipt?.card
      ensure(pin, 'A verified card is required.', 409)
      await checkArtifact(ctx, a, candidate, pin, 'gate')
      checked = digest(pin)
    }
  }
  return ctx.store.transaction(async (tx) => {
    const prior = await tx.get<{ runId: string; hash: string }>('command', key)
    if (prior) {
      ensure(hash === prior.hash, 'This key was already used with another request.', 409)
      const r = await tx.get<Run>('run', prior.runId)
      ensure(r, 'Missing run for accepted command.', 409)
      requireRole(a, r.model, r.environment)
      return r
    }
    const start = cmd.action === 'launch' || cmd.action === 'retry'
    if (cmd.action === 'retry') ensure(cmd.request?.retryOf, 'Review the failed run before retrying.')
    const existing = start ? await tx.get<Run>('run', cmd.runId) : null
    const r = start ? await launch(tx, cmd, a, existing) : await update(tx, ctx, cmd, a)
    if (checked)
      ensure(checked === digest(r.repair ?? r.receipt?.card ?? null), 'Card changed during review.', 409)
    const meta = { ...scope(r), actor: a.id, action: cmd.action }
    tx.put(
      'command',
      key,
      { hash, runId: r.id, operationId: r.operationId, at: now(), action: cmd.action },
      meta,
    )
    // A second click can use another key but still identify the same reviewed
    // operation. Reserve the key without emitting another launch revision.
    if (!existing) record(tx, r, cmd.action, a.id)
    return r
  })
}
export async function verify(ctx: Context, a: Principal, body: Json) {
  ensure(body && typeof body.id === 'string', 'Supply a handoff JSON file.')
  const id = body.id
  // Read issuance and current eligibility from one authoritative snapshot.
  return ctx.store.transaction(async (tx) => {
    const issued = await tx.get<Json>('handoff', id)
    if (!issued) return { valid: false, current: false }
    const model = String(issued.model),
      environment = String(issued.environment)
    requireRole(a, model, environment)
    const { digest: checksum, ...payload } = body
    const valid = checksum === digest(payload) && digest(issued) === digest(body)
    if (!valid) return { valid, current: false }
    const key = bindingId(model, environment)
    const [champion, binding, run] = await Promise.all([
      tx.get<Champion>('champion', key),
      tx.get<Binding>('binding', key),
      tx.get<Run>('run', String(issued.runId)),
    ])
    const current =
      !!binding &&
      !!run?.decision &&
      run.evaluation === 'eligible' &&
      run.ingestion === 'verified' &&
      champion?.runId === issued.runId &&
      digest(champion) === digest(issued.champion ?? null) &&
      digest(issued.receipt ?? null) === digest(run.receipt ?? null) &&
      digest(issued.decision ?? null) === digest(run.decision) &&
      digest(binding.policy) === digest(run.decision.policy) &&
      (!binding.policy.requireCard ||
        (run.card === 'verified' && digest(issued.card) === digest(run.repair ?? run.receipt?.card ?? null)))
    return { valid, current }
  })
}
