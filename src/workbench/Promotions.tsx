import { useState } from 'react'
import { ArrowRight, Check, ClipboardCheck, Crown, FileCheck2, GitPullRequest, ShieldCheck, X } from 'lucide-react'
import { Button, Empty, Field, PageTitle, SearchBox, useAction } from '../components/ui'
import type { Command, Json, Run } from '../corporate'
import { request } from './api'
import { useBoard } from './context'
import { EnvironmentComparison } from './EnvironmentComparison'
import { allowed, champion, current, decisionState, inScope, labelFor, latestFirst, metricName, missingRequiredCard, needsDecision, relatedRetraining, runLink, scoreFor, summarize } from './lifecycle'
import { href } from './navigation'
import { Badge, date, Dialog, Facts, JsonDetails, metric, Notice, Panel, readable, short, Value } from './primitives'
import { Export, filename, PolicyFacts, ResourcesPanel } from './ResourcesPanel'

export function Destinations({ source }: { source: Run }) {
  const { state } = useBoard()
  const profile = state.profiles.find(p => p.id === source.environment)
  if (!source.accepted || !profile?.destinations.length) return null
  return <div className="wb-actions">
    {profile.destinations.map(environment => {
      const target = { model: source.model, environment }
      const label = labelFor(state, environment)
      const related = relatedRetraining(state,source,environment)
      const reason = !allowed(state, 'contributor', target) ? 'Contributor access required' :
        !state.bindings.some(b => inScope(b, target)) ? 'Add a destination binding' :
          source.ingestion !== 'verified' || !source.receipt ? 'Verify source evidence first' :
            !(source.selectionDecision ?? source.decision)?.eligible ? 'No qualified source decision' :
            missingRequiredCard(source) ? 'Restore the source card first' : ''
      return reason ? <span key={environment} className="wb-caption">{label} · {reason}
        {' '}{missingRequiredCard(source) ? <a href={href('run', runLink(source))}>Source run</a> :
          <a href={href('resources', target)}>Settings</a>}</span> :
        <div key={environment} className="wb-actions">
          {related && <a className="wb-inline" href={href('run',runLink(related))}>
            {label} · {summarize(related).label} <ArrowRight size={14} aria-hidden="true" />
          </a>}
          <a className={related ? 'btn secondary' : 'btn primary'} href={href('train', { ...target, source: source.id })}>
            <ArrowRight size={15} />Retrain in {label}
          </a>
        </div>
    })}
  </div>
}

export function PromotionPath() {
  const { state, model, profile, scope } = useBoard()
  if (!model || !profile) return null
  const c = champion(state, { model: model.id, environment: profile.id })
  const incumbent = c && state.runs.find(r => r.id === c.runId)
  return <Panel icon={GitPullRequest} title="Promotion path" aside={<a href={href('promotions', scope)}>Review history</a>}>
    <div className="wb-pad wb-stack">
      <div className="wb-path">
        <a className="wb-path-node" href={href('overview', scope)}><Badge tone="info">{profile.name}</Badge>
          {c ? 'Champion rev ' + c.revision : 'No champion'}</a>
        {profile.destinations.length > 0 && <ArrowRight size={16} />}
        <div className="wb-actions">{profile.destinations.map(environment => {
          const dest = { model: model.id, environment }
          const target = champion(state, dest)
          return <a key={environment} className="wb-path-node" href={href('overview', dest)}>
            <strong>{labelFor(state, environment)}</strong>{target ? 'Champion rev ' + target.revision : 'No champion'}</a>
        })}</div>
      </div>
      <div><EnvironmentComparison source={incumbent} /></div>
      {profile.destinations.length ?
        incumbent ? <Destinations source={incumbent} /> :
          <p className="wb-muted">Accept a verified champion to start fresh training in the next environment.</p> :
        <p className="wb-muted">No outgoing path. {incumbent ?
          <a href={href('run', runLink(incumbent))}>Open the champion and handoff</a> :
          'Accept a verified champion to prepare a handoff.'}</p>}
    </div>
  </Panel>
}

export function VerifyHandoff({ handoff }: { handoff?: Json }) {
  const action = useAction()
  const [open, setOpen] = useState(false)
  const [body, setBody] = useState('')
  const [result, setResult] = useState<{ valid: boolean; current: boolean }>()
  const reset = (text: string) => { setBody(text); action.setError(''); setResult(undefined) }
  return <>
    <Button icon={ShieldCheck} onClick={() => { reset(handoff ? JSON.stringify(handoff, null, 2) : ''); setOpen(true) }}>Verify handoff</Button>
    {open && <Dialog title="Verify handoff" close={() => { if (!action.busy) setOpen(false) }}>
      <p>The service checks the canonical digest against the issuance record and looks up the current champion.</p>
      <Field label="Handoff file">
        <input type="file" accept="application/json,.json" disabled={action.busy} onChange={event => {
          const file = event.currentTarget.files?.[0]
          reset('')
          if (file) void action.run(async () => {
            if (file.size > 2_000_000) throw Error('Choose a JSON file smaller than 2 MB.')
            reset(await file.text())
          })
        }} />
      </Field>
      <Field label="Handoff JSON">
        <textarea className="wb-code" rows={7} value={body} disabled={action.busy} onChange={e => reset(e.target.value)} />
      </Field>
      {action.error && <Notice tone="bad">{action.error}</Notice>}
      {result && <div role="status"><Notice tone={result.valid ? 'good' : 'bad'}>
        {result.valid ? 'Verified issuance. ' + (result.current ? 'This model is still the champion.' :
          'The historical handoff remains valid. The champion has since changed.') : 'Verification failed. This handoff does not match an issued record.'}
      </Notice></div>}
      <div className="wb-actions wb-end">
        <Button variant="primary" icon={ShieldCheck} disabled={action.busy || !body.trim()} onClick={() => {
          setResult(undefined)
          void action.run(async () => {
            let parsed: unknown
            try { parsed = JSON.parse(body) }
            catch { throw Error('Choose the original JSON download or paste a complete handoff document.') }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('A handoff must be a JSON object.')
            setResult(await request('verify', parsed))
          })
        }}>{action.busy ? 'Checking…' : 'Check issuance'}</Button>
      </div>
    </Dialog>}
  </>
}

export function Handoff({ run }: { run: Run }) {
  const { state } = useBoard()
  if (!run.handoff) return null
  return <Panel className="wb-handoff" title="Handoff created" icon={FileCheck2} aside={<VerifyHandoff handoff={run.handoff} />}>
    <div className="wb-pad wb-stack">
      <p>Issued for {run.resolved.profile.name} champion revision {run.accepted?.revision}.
        {' '}{current(state, run) ? 'This is the current champion.' : 'This is a historical issuance.'}</p>
      <JsonDetails title="Immutable handoff" filename={filename('handoff', run.id, run)} value={run.handoff} />
    </div>
  </Panel>
}

type ApprovalAction = 'approve' | 'reject' | 'accept' | 'handoff' | 'reconcile'
const titles: Record<ApprovalAction, string> = {
  approve: 'Approve', reject: 'Reject', accept: 'Accept champion', handoff: 'Create handoff', reconcile: 'Reevaluate decision',
}

function DecisionDialog({ run, action, changed, close }: { run: Run; action: ApprovalAction; changed: boolean; close: () => void }) {
  const { command } = useBoard()
  const [key] = useState(() => crypto.randomUUID())
  const [reason, setReason] = useState('')
  const submit = useAction()
  const review = action === 'approve' || action === 'reject'
  const gate = review ? run.pendingGate : undefined
  const hash = gate === 'training' ? run.resolved.hash : run.decision?.hash
  const policy = run.decision?.policy ?? run.resolved.binding.policy
  const title = titles[action] + (gate ? ' ' + gate : '')
  const confirmation = action === 'approve' ? 'Confirm approval' : action === 'reject' ? 'Confirm rejection' :
    action === 'accept' ? 'Confirm selection' : action === 'handoff' ? 'Issue handoff' : 'Reevaluate'
  const { dataset, pipeline, settings } = run.resolved
  return <Dialog title={title} close={() => { if (!submit.busy) close() }}>
    <Facts rows={[
      ['Model', run.resolved.model.name], ['Environment', run.resolved.profile.name],
      ['Run', <Value label="run ID" value={run.id} />],
      ['Requested by', run.actor],
      ['Dataset', dataset.id + ' · v' + dataset.revision],
      ...(run.decision ? [
        ['Candidate', run.receipt?.selectedModel.family + ' · ' + metricName(policy.metric) + ' ' + metric(scoreFor(run))],
        ['Incumbent', run.decision.incumbentRevision ? 'Revision ' + run.decision.incumbentRevision : 'None'],
        ['Evaluation', (run.receipt?.basis.rows.toLocaleString() ?? 'Unreported') + ' test rows · ' + readable(run.evaluation)],
      ] as [string, string][] : [
        ['Execution', settings.project + ' / ' + settings.region],
        ['Training identity', settings.runner],
        ['Pipeline', pipeline.name + ' · v' + pipeline.revision + ' · ' + short(pipeline.commit)],
        ['Training settings', settings.budget + ' trials · ' + settings.cpu + ' CPU · ' + settings.memory + ' GiB · ' + settings.timeoutSeconds + ' s'],
      ] as [string, string][]),
      ['Context digest', <Value label="context hash" value={hash} />],
    ]} />
    <details><summary>Policy and approval gates</summary><PolicyFacts policy={policy} /></details>
    {action === 'accept' && <Notice>Acceptance changes the current champion for this model and environment.</Notice>}
    {action === 'handoff' && <Notice>Issue a permanent handoff for champion revision {run.accepted?.revision}. A later decision cannot overwrite this issuance.</Notice>}
    {action === 'approve' && gate === 'training' && <Notice>Approval releases this request to the training queue.</Notice>}
    {action === 'reconcile' && <Notice>The worker will check the decision against the authoritative incumbent and policy. Changed evidence can require a new approval.</Notice>}
    {review && <Field label="Reason" help="Required. Keep confidential details and patient information out of the audit record.">
      <textarea value={reason} onChange={event => setReason(event.currentTarget.value)} rows={3} maxLength={512} required disabled={submit.busy || changed} />
    </Field>}
    {submit.error && <Notice tone="bad">{submit.error}</Notice>}
    {changed && !submit.busy && <Notice tone="bad">The review context changed while this dialog was open. Go back and inspect the latest evidence before deciding.</Notice>}
    <div className="wb-actions wb-end">
      <Button disabled={submit.busy} onClick={close}>Back</Button>
      <Button variant={action === 'reject' ? 'danger' : 'primary'}
        disabled={submit.busy || changed || (review && !reason.trim())} onClick={() => void submit.run(async () => {
          const cmd: Command = { action, key, runId: run.id, hash,
            ...(review ? { gate, reason: reason.trim() } : {}),
            ...(action === 'accept' ? { expectedRevision: run.decision?.incumbentRevision } : {}) }
          await command(cmd)
          close()
        })}>{submit.busy ? 'Saving…' : confirmation}</Button>
    </div>
  </Dialog>
}

export function DecisionActions({ run }: { run: Run }) {
  const { state } = useBoard()
  // Keep the reviewed context fixed even if another browser advances the decision while the dialog is open.
  const [dialog, setDialog] = useState<{ run: Run; action: ApprovalAction }>()
  const { decision, pendingGate, accepted } = run
  const policy = decision?.policy ?? run.resolved.binding.policy
  const contributor = allowed(state, 'contributor', run)
  const approver = allowed(state, policy.approverRole, run)
  const separate = policy.separateDuties && run.actor === state.actor
  const {
    live, stale, policyChanged, cardRequired, superseded, unsuitable, rejected, blocked, canReconcile, measuring, rendering,
  } = decisionState(state, run)
  const open = (action: ApprovalAction) => setDialog({ run, action })
  const changed = !!dialog && (dialog.run.pendingGate !== pendingGate || dialog.run.decision?.hash !== decision?.hash ||
    dialog.run.accepted?.revision !== accepted?.revision || !!dialog.run.handoff !== !!run.handoff ||
    (dialog.action === 'reconcile' ? !canReconcile : blocked))
  return <Panel className="wb-decisions" title="Decision and approvals" icon={ClipboardCheck}
    aside={pendingGate && <Badge tone="warn">{readable(pendingGate)} approval pending</Badge>}>
    <div className="wb-pad wb-stack">
      {!live && !run.handoff && <Notice tone="warn">The current binding is unavailable. <a href={href('resources', run)}>Review environment access</a></Notice>}
      {rendering && <p role="status">Decisions are paused while the new card is being rendered.</p>}
      {measuring && <p role="status">The worker is checking the candidate against the current policy and champion.</p>}
      {stale && <Notice tone="warn">The incumbent changed. Reevaluate before accepting this candidate.</Notice>}
      {policyChanged && live && <>
        <Notice tone="warn">The current policy differs from this evidence. {canReconcile ?
          'Reevaluate to apply the new rule and request any required approvals.' :
          pendingGate === 'training' ? 'Cancel this request and review a new request under the current policy.' :
            'Review the current policy before proceeding.'}{' '}
          <a href={href('resources', { model: run.model, environment: run.environment })}>Open settings</a>
        </Notice>
        <details><summary>Current policy · binding v{live.revision}</summary><PolicyFacts policy={live.policy} /></details>
      </>}
      {cardRequired && <Notice tone="warn">This policy requires a verified card. Recheck the original or render a new version from the pinned notebook.</Notice>}
      {pendingGate === 'handoff' && run.repair && <Notice>The report changed after training. Review the repaired card before approving handoff.</Notice>}
      {pendingGate && !blocked && <>
        <p>Review the {pendingGate === 'training' ? 'destination, configuration and training limits' :
          'actual candidate, common evaluation basis and policy'} for {run.resolved.profile.name}.</p>
        {!approver || separate ? <Notice tone="warn">{separate ? 'The request must be approved by a different person.' :
          'This gate requires the ' + policy.approverRole + ' role in this environment.'}</Notice> :
          <div className="wb-actions">
            <Button variant="primary" icon={Check} onClick={() => open('approve')}>Approve {pendingGate}</Button>
            <Button variant="danger" icon={X} onClick={() => open('reject')}>Reject</Button>
          </div>}
      </>}
      {!pendingGate && !accepted && !decision && <p>{run.execution === 'rejected' ? 'Training request rejected.' :
        'Champion selection requires verified artifacts and an eligible evaluation.'}</p>}
      {rejected && <Notice tone="bad">A reviewer rejected this decision context.</Notice>}
      {!pendingGate && !accepted && decision && !rejected && !decision.eligible && run.evaluation === 'ineligible' &&
        <p>This candidate did not satisfy the recorded rule.</p>}
      {!pendingGate && !accepted && decision && !blocked &&
        (contributor ?
          <div className="wb-actions"><Button variant="primary" icon={Crown} onClick={() => open('accept')}>Accept champion</Button></div> :
          <Notice tone="warn">A contributor can accept this candidate.</Notice>)}
      {canReconcile && <div className="wb-actions">
        <Button small onClick={() => open('reconcile')}>Reevaluate decision</Button>
      </div>}
      {accepted && <>
        <p>Accepted as champion revision {accepted.revision} by {accepted.actor} on {date(accepted.at)}.</p>
        {unsuitable && !run.handoff && !measuring && <Notice tone="warn">The historical acceptance is preserved. Issuance requires an eligible decision on the current evidence.</Notice>}
        {run.selectionDecision && <Export type="comparison" scope={run} id={run.id}
          title="Original selection decision" value={run.selectionDecision} />}
        {superseded && !run.handoff && <p className="wb-muted">A later champion supersedes this revision for new handoffs.</p>}
        {!run.handoff && !pendingGate && !blocked && (
          contributor ? <div className="wb-actions"><Button variant="primary" icon={FileCheck2} onClick={() => open('handoff')}>Create handoff</Button></div> :
          <Notice tone="warn">A contributor can create the handoff.</Notice>)}
        <Destinations source={run} />
      </>}
      {run.approvals.length > 0 && <div className="wb-approval-list">
        {run.approvals.map((approval, i) => <div key={i}>
          <Badge tone={approval.approved ? 'good' : 'bad'}>{readable(approval.gate)} {approval.approved ? 'approved' : 'rejected'}</Badge>
          <p>{approval.actor} · {approval.role} · {date(approval.at)}</p><p>{approval.reason}</p>
          {decision && approval.gate !== 'training' && approval.context !== decision.hash &&
            <small className="wb-muted">Historical review · evidence has changed</small>}
        </div>)}
      </div>}
      <details><summary>Recorded policy</summary><PolicyFacts policy={policy} /></details>
      <Export scope={run} id={run.id} type="approvals" value={{ approvals: run.approvals, accepted, pendingGate }}
        title="Approval and acceptance history" />
      {dialog && <DecisionDialog {...dialog} changed={changed} close={() => setDialog(undefined)} />}
    </div>
  </Panel>
}

export function Promotions() {
  const { state, route, scope } = useBoard()
  const [filter, setFilter] = useState(route.filter || 'all')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const search = query.trim().toLowerCase()
  const runs = state.runs.filter(r => inScope(r, scope) && (!search ||
    [r.id, r.operationId, r.actor, r.resolved.model.name, r.model, r.resolved.profile.name, r.request.sourceRunId,
      ...r.approvals.map(a => a.actor)].some(v => v?.toLowerCase().includes(search))) &&
    (filter === 'approvals' ? !!r.pendingGate : filter === 'handoffs' ? !!r.handoff :
      filter === 'retraining' ? !!r.request.sourceRunId : filter === 'acceptance' ? needsDecision(r) :
        r.request.sourceRunId || r.pendingGate || r.accepted || r.approvals.length || needsDecision(r)))
    .sort((a, b) => Number(!!b.pendingGate) - Number(!!a.pendingGate) || latestFirst(a, b))
  const last = Math.max(0, Math.ceil(runs.length / 20) - 1)
  const index = Math.min(page, last)
  const sources = new Map(state.runs.map(r => [r.id, r]))
  return <>
    <PageTitle title="Promotions & approvals" subtitle="Review gates, retrain a pinned recipe and verify issued handoffs.">
      <VerifyHandoff />
    </PageTitle>
    <PromotionPath />
    <Panel title={<>Review history <span className="wb-count">{runs.length}</span></>} aside={<div className="wb-actions">
      <SearchBox placeholder="Search model, run or reviewer" value={query} set={value => { setQuery(value); setPage(0) }} />
      <select aria-label="Review filter" value={filter} onChange={event => { setFilter(event.target.value); setPage(0) }}>
        <option value="all">All reviews</option><option value="approvals">Awaiting approval</option>
        <option value="acceptance">Awaiting acceptance</option><option value="retraining">Retraining</option>
        <option value="handoffs">Handoffs</option>
      </select></div>}>
      {runs.length ? <div className="wb-table" tabIndex={0} role="region" aria-label="Promotion and approval history"><table className="wb-run-table">
        <thead><tr><th>Model & destination</th><th>Origin</th><th>Gate or decision</th><th>Requested</th><th>Action</th></tr></thead>
        <tbody>{runs.slice(index * 20, (index + 1) * 20).map(run => {
          const status = summarize(run)
          const origin = run.request.sourceRunId && sources.get(run.request.sourceRunId)
          return <tr key={run.id}>
            <td><a href={href('run', runLink(run))}>{run.resolved.model.name} · {run.resolved.profile.name}</a>
              <small>{short(run.id)}</small></td>
            <td data-column="Origin">{origin ? <a href={href('run', runLink(origin))}>{origin.resolved.profile.name} · rev {origin.accepted?.revision}</a> :
              run.request.sourceRunId ? 'Source restricted' : 'Direct training'}</td>
            <td data-column="Gate or decision"><Badge tone={status.tone}>{status.label}</Badge>
              <small>{run.pendingGate ? readable(run.pendingGate) : run.accepted && 'Revision ' + run.accepted.revision}</small></td>
            <td data-column="Requested">{date(run.createdAt)}<small>{run.actor}</small></td>
            <td><a className="wb-inline" href={href('run', runLink(run))}>
              {run.pendingGate ? 'Review' : run.handoff ? 'Open handoff' : 'Open run'}<ArrowRight size={14} /></a></td>
          </tr>
        })}</tbody>
      </table></div> : <Empty title="No reviews in this view" icon={ClipboardCheck}
        message="Training requests, eligible candidates and retraining history appear here.">
        {query || filter !== 'all' ? <Button onClick={() => { setQuery(''); setPage(0); setFilter('all') }}>Clear filters</Button> :
          <a className="btn secondary" href={href('runs', scope)}>View runs</a>}
      </Empty>}
      {last > 0 && <div className="wb-pager">
        <Button small onClick={() => setPage(index - 1)} disabled={!index}>Previous</Button>
        Page {index + 1} of {last + 1}
        <Button small onClick={() => setPage(index + 1)} disabled={index >= last}>Next</Button>
      </div>}
    </Panel>
    <p className="wb-caption">Accepted source revisions retain their recipe pins. A later source champion or failed retrain does not remove an earlier valid candidate.</p>
    <ResourcesPanel />
  </>
}
