import { runEvidence } from '../wbExport'
import { useEffect, useState } from 'react'
import {
  ArrowUpRight, CheckCircle2, Clock3, Crown, Download, FileCode2, FileText, FolderArchive,
  History, RefreshCw, RotateCcw, Square, Workflow,
} from 'lucide-react'
import { Button, PageTitle, useAction } from '../components/ui'
import type { Artifact, Run } from '../corporate'
import { artifactUrl } from './api'
import { useBoard } from './context'
import { allowed, approvalStatus, current, elapsed, metricName, runLink, summarize } from './lifecycle'
import { href } from './navigation'
import { Performance } from './Performance'
import { Badge, CopyValue, date, Dialog, Facts, Notice, Panel, readable, short, Value } from './primitives'
import { DecisionActions, Handoff } from './Promotions'
import { Diff, Export, ResourcesPanel } from './ResourcesPanel'
import './run-workflows.css'
import { cancellationDeadline, stepStatus, trainingStatus, vertexLabel } from './execution'
import { RuntimeHistory } from './RuntimeHistory'

function RunSections({ run, hasCard }: { run: Run; hasCard: boolean }) {
  const sections = [
    ...(run.receipt ? [['Comparison', 'wb-performance']] : []),
    ...(run.receipt && run.resolved.pipeline.adapter === 'healthpipe-v1'
      ? [[run.receipt.task === 'regression' ? 'Metric verification' : 'Thresholds', 'wb-operating']] : []),
    ['Decisions', 'wb-decisions'],
    ...(hasCard ? [['Card', 'wb-card']] : []),
    ...(run.handoff ? [['Handoff record', 'wb-handoff']] : []),
    ...(run.request.sourceRunId || run.request.retryOf ? [['Lineage', 'wb-lineage']] : []),
    ['Execution details', 'wb-execution'],
    ...(run.receipt ? [['Artifacts', 'wb-artifacts']] : []),
    ['Timeline', 'wb-history'],
  ]
  return <nav className="wb-run-links" aria-label="Run sections">
    {sections.map(([label, target]) => <Button variant="text" small key={target} onClick={() => {
      const heading = document.querySelector<HTMLElement>('.wb-run-layout .' + target + ' h2')
      if (!heading) return
      heading.tabIndex = -1
      heading.focus({ preventScroll: true })
      heading.scrollIntoView({ block: 'start' })
    }}>{label}</Button>)}
  </nav>
}

function WorkflowStatus({ run }: { run: Run }) {
  const { command, state } = useBoard()
  const [confirming, setConfirming] = useState(false)
  const action = useAction()
  const contributor = allowed(state, 'contributor', run)
  const executing = ['running', 'cancel requested'].includes(run.execution)
  const deadline = cancellationDeadline(run)
  const stale = executing && Date.now() - Date.parse(run.observedAt) > 90_000
  const failed = ['failed', 'cancelled'].includes(run.execution)
  const followUp = failed && state.runs.find(r => r.request.retryOf === run.id && r.execution !== 'cancelled')
  const cancelable = ['running', 'queued', 'approval pending'].includes(run.execution)
  const verifying = run.execution === 'succeeded' && run.ingestion === 'pending'
  const canObserve = executing || (run.execution === 'succeeded' && run.ingestion !== 'verified' &&
    (!verifying || !!run.error || Date.now() - Date.parse(run.observedAt) > 90_000))
  const stopped = failed || run.execution === 'rejected'
  const winning = current(state, run)
  const stages = [
    ['Training', trainingStatus(run)],
    ['Archive', stopped && run.ingestion === 'waiting' ? 'Not verified' : run.ingestion],
    ['Evaluation', stopped && run.evaluation === 'waiting' ? 'Not run' : run.evaluation],
    ['Model card', stopped && run.card === 'waiting' ? 'Unavailable' : run.card],
    ['Approval', approvalStatus(run)],
    ['Champion', winning ? 'Current' : run.accepted ? 'Historical' : 'Not accepted'],
    ['Handoff', run.handoff ? 'Created' : 'Not issued'],
  ]
  return <Panel>
    <div className="wb-stages">{stages.map(([name, value]) => <div key={name}>
      <small>{name}</small><strong>{readable(value)}</strong>
    </div>)}</div>
    <div className="wb-pad wb-stack">
      <div className="wb-between">
        <div className="wb-meta">
          <span><Clock3 size={14} />Elapsed {elapsed(run.startedAt, run.finishedAt || run.observedAt)}</span>
          <span>Observed {date(run.observedAt)}</span>
          {run.jobState && <Badge>{vertexLabel(run.jobState)}</Badge>}
          {run.jobUrl?.startsWith('https://console.cloud.google.com/') &&
            <a target="_blank" rel="noreferrer" href={run.jobUrl} className="wb-inline">Open Vertex job<ArrowUpRight size={14} /></a>}
        </div>
        {contributor && <div className="wb-actions">
          {canObserve && <Button small icon={RefreshCw} disabled={action.busy} onClick={() => void action.run(async () => {
            await command({ action: 'refresh', runId: run.id, key: crypto.randomUUID() })
          })}>{verifying ? 'Check archive' : run.execution === 'succeeded' ? 'Retry ingestion' :
            run.error && !run.jobState ? 'Recover submission' : 'Refresh job'}</Button>}
          {cancelable && <Button small disabled={action.busy} variant="danger" icon={Square} onClick={() => setConfirming(true)}>Cancel run</Button>}
          {failed && !followUp && <a className="btn primary small" href={href('train', { model: run.model, environment: run.environment, retry: run.id })}>
            <RotateCcw size={14} />Retry training
          </a>}
        </div>}
      </div>
      {run.execution === 'queued' && <Notice>
        Waiting for a worker slot in <strong>{run.resolved.settings.project} · {run.resolved.settings.region}</strong>.
        The shared limit for this request is {run.resolved.settings.concurrency} concurrent {run.resolved.settings.concurrency === 1 ? 'job' : 'jobs'}.
        You can close this page. The worker will pick up the queued request.
      </Notice>}
      {verifying && !run.error && <Notice>Training finished. The worker is checking the archive and replaying the saved model.
        You can close this page while verification runs.</Notice>}
      {!!run.steps?.length && <div className="wb-meta" aria-live="polite">
        {run.steps.map(step=><span key={step.role}>
          <strong>{readable(step.role)}</strong> · {stepStatus(step)}
        </span>)}
      </div>}
      {executing && deadline && <p className="wb-caption">
        {trainingStatus(run) === 'Waiting for compute' && 'Vertex is provisioning compute. This wait counts toward the deadline. '}
        {run.execution === 'cancel requested' ?
          'Cancellation has been requested. Waiting for Vertex to confirm the final outcome.' :
          <>The worker requests cancellation at <Value label="cancellation deadline" value={deadline}
            display={date(deadline)} mono={false} /> if the pipeline is still active.</>}
      </p>}
      {stale && <Notice tone="warn">Observation is stale. {contributor ? 'Refresh the job' : 'Ask a contributor to refresh the job'} to check its current status. No additional fit is submitted.</Notice>}
      {followUp && <Notice>A linked retry already exists. <a href={href('run', runLink(followUp))}>
        Open attempt {followUp.attempt} · {summarize(followUp).label}</a></Notice>}
      {!contributor && (failed || run.ingestion === 'failed') && !followUp &&
        <Notice>A contributor can {failed ? 'review a new training attempt' : 'retry verification of the existing archive'} in this environment.</Notice>}
      {run.execution === 'cancel requested' && <Notice tone="warn">Cancellation was requested. The worker is waiting for confirmation. Training may still finish.</Notice>}
      {run.execution === 'cancelled' && <Notice>Cancellation confirmed. No candidate was recorded. Retrying starts a new attempt.</Notice>}
      {run.error && followUp && <details>
        <summary>Original failure on attempt {run.attempt}</summary>
        <p>{run.error}</p>
      </details>}
      {run.error && !followUp && run.execution !== 'cancelled' && <Notice tone="bad">{run.error}
        {run.ingestion === 'failed' && ' Restore access to the original outputs, then retry ingestion without fitting again.'}
        {run.evaluation === 'blocked' && ' Resolve the evidence issue before reevaluating this candidate.'}
        {' '}<a href={href('data', { model: run.model, environment: run.environment, id: run.resolved.dataset.id })}>Review destination inputs</a>
        {' · '}<a href={href('pipelines', { model: run.model, environment: run.environment })}>Check pipeline</a>
      </Notice>}
      {action.error && <Notice tone="bad">{action.error}</Notice>}
      {confirming && <Dialog title="Cancel run" close={() => setConfirming(false)}>
        <p>Request cancellation for {run.resolved.model.name} in {run.resolved.profile.name} · {run.id}. A running job can finish before the request is confirmed.</p>
        {!cancelable && <Notice tone="warn">The execution changed to {readable(run.execution)}. Return to the run for the latest result.</Notice>}
        <div className="wb-actions wb-end"><Button onClick={() => setConfirming(false)}>Keep run</Button>
          <Button variant="danger" disabled={!cancelable || action.busy} onClick={() => void action.run(async () => {
            setConfirming(false)
            await command({ action: 'cancel', runId: run.id, key: crypto.randomUUID() })
          })}>Request cancellation</Button></div>
      </Dialog>}
    </div>
  </Panel>
}

function Execution({ run }: { run: Run }) {
  return <Panel title="Execution" className="wb-execution" icon={Workflow}>
    <div className="wb-pad wb-stack">
      <Facts rows={[
        ['Run ID', <Value label="run ID" value={run.id} />], ['Operation', <Value label="operation ID" value={run.operationId} />],
        ['Attempt', run.attempt], ['Requested by', <Value label="requester identity" value={run.actor} />], ['Pipeline', run.resolved.pipeline.name],
        ['Job ID', <Value label="job ID" value={run.resolved.job} />],
        ['Job status', run.jobState ? <Value value={run.jobState} label="job status" /> : 'Not observed'],
        ['Requested', date(run.createdAt)], ['Capacity reserved', run.startedAt ? date(run.startedAt) : 'Not observed'],
        ['Finished', run.finishedAt ? date(run.finishedAt) : 'Not observed'],
      ]} />
      {run.steps?.map(step => <details key={step.role}>
        <summary>{readable(step.role)} · {stepStatus(step)}</summary>
        <Facts rows={[
          ['Pipeline task', <Value value={step.task} label="pipeline task"/>],
          ['Task status', step.state],
          ['Task started', date(step.startedAt)], ['Task finished', date(step.finishedAt)],
          ['Custom job', <Value value={step.customJob} label="custom job ID" />],
          ...(step.computeState ? [['Compute status', step.computeState] as [string, string]] : []),
        ]}/>
      </details>)}
      {run.checks && <details>
        <summary>Preflight at submission</summary>
        <Facts rows={run.checks.map(c => [c.name + ' · ' + c.status, c.detail])} />
        {run.recommendation && <p>{run.recommendation}</p>}
        {run.runtimeHistory && <RuntimeHistory history={run.runtimeHistory} scope={run} />}
      </details>}
      <Export type="run" id={run.id} scope={run} title="Run record JSON" value={run} />
      {run.receipt && <Export type="receipt" id={run.id} scope={run} title="Normalized training receipt" value={run.receipt} />}
    </div>
  </Panel>
}

function Timeline({ run }: { run: Run }) {
  return <Panel className="wb-history" icon={History} title="Confirmed timeline" aside={
    <a href={href('resources', { ...runLink(run), filter: 'catalog' })}>Catalog history</a>}>
    <ol className="wb-timeline">
      {run.timeline.map((entry, index) => <li key={index}>
        <CheckCircle2 size={16} aria-hidden="true" /><div>{entry.message}
          <time dateTime={entry.at}>{date(entry.at)}</time>
        </div>
      </li>)}
    </ol>
  </Panel>
}

function ReportRepair({run}: {run: Run}) {
  const { state, command } = useBoard()
  const [repair, setRepair] = useState(false)
  const action = useAction()
  if (run.resolved.pipeline.adapter !== 'healthpipe-v1' ||
      !run.receipt?.artifacts.some(a => a.path === 'executed.ipynb')) return null
  if (run.repairStatus === 'queued') return <p role="status">Rendering from the pinned notebook…</p>
  return <>
    {run.repairError && <Notice tone="warn">Report repair failed. {run.repairError}</Notice>}
    {allowed(state, 'contributor', run) && (run.evaluation === 'waiting' ?
      <p className="wb-caption">Rendering is available when the current evaluation finishes.</p> :
      <div><Button small disabled={action.busy} icon={RotateCcw} onClick={() => setRepair(true)}>Render card again</Button></div>)}
    {action.error && <Notice tone="bad">{action.error}</Notice>}
    {repair && <Dialog title="Render card again" close={() => setRepair(false)}>
      <p>Generate a new version from the verified executed notebook. Training and its original receipt stay intact. Approval may be required for updated evidence.</p>
      <Button variant="primary" disabled={action.busy || run.evaluation === 'waiting'} onClick={() => void action.run(async () => {
        setRepair(false)
        await command({ action: 'repair', key: crypto.randomUUID(), runId: run.id })
      })}>Render from notebook</Button>
    </Dialog>}
  </>
}

function CardPreview({ run, card, index }: { run: Run; card: Artifact; index: number }) {
  const { refresh } = useBoard()
  const [open, setOpen] = useState(false)
  const [checking, setChecking] = useState(false)
  const [issue, setIssue] = useState('')
  const url = artifactUrl(run.id, index)
  const download = artifactUrl(run.id, index, true)
  const verify = async (show: boolean) => {
    setChecking(true)
    try {
      const response = await fetch(url, { method: 'HEAD', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30_000) })
      if (!response.ok) {
        const reasons: Record<number, string> = {
          403: 'Access denied', 404: 'Card missing', 409: 'Card generation or digest mismatch',
          413: 'Card is too large for preview', 422: 'Malformed card',
        }
        setIssue(reasons[response.status] ?? 'Preview unavailable. Check the archive and permissions.')
        await refresh()
        return
      }
      setIssue('')
      if (show) setOpen(true)
      if (run.card !== 'verified') await refresh()
    } catch { setIssue('Card could not be reached. Check the connection and try again.') }
    finally { setChecking(false) }
  }
  useEffect(() => { setIssue(''); setOpen(false) }, [card.sha256, card.uri])
  const unavailable = issue || (run.card !== 'verified' ? 'Card status · ' + readable(run.card) : '')
  const copyLabel = card.uri.startsWith('gs://') ? 'Copy GCS URI' : 'Copy card URI'
  return <Panel className="wb-card" icon={FileText} title="Model card" aside={<Badge tone={unavailable ? 'warn' : 'good'}>
    {unavailable ? readable(run.card === 'verified' ? 'check required' : run.card) : 'Verified'}
  </Badge>}>
    <div className="wb-pad wb-stack">
      <p>{run.repair ? 'Rendered again from the pinned executed notebook.' : 'Notebook-derived HTML from the training archive.'}</p>
      <div className="wb-actions">
        <Button variant="primary" icon={FileText} disabled={checking} onClick={() => void verify(true)}>
          {checking ? 'Checking…' : 'Open model card'}</Button>
        <a className="btn secondary" href={download} download><Download size={15} />Download</a>
        <CopyValue label="card URI" text={copyLabel} value={card.uri} />
      </div>
      {unavailable && <Notice tone="warn">{unavailable}. Training status is tracked separately.
        {' '}<Button variant="text" small disabled={checking} onClick={() => void verify(false)}>Recheck</Button></Notice>}
      {!!run.receipt?.completion && typeof run.receipt.completion === 'object' &&
        <p className="wb-caption">Archive notebook · {String(Reflect.get(run.receipt.completion, 'notebook') ?? 'unknown')} · Independent renderer · {String(Reflect.get(run.receipt.completion, 'renderer') ?? 'unknown')}</p>}
      <details>
        <summary>Report location and integrity</summary>
        <ArtifactPins artifact={card} />
      </details>
      <ReportRepair run={run} />
      {open && <Dialog wide title="Model card" close={() => setOpen(false)}>
        {run.resolved.pipeline.adapter === 'healthpipe-v1' && <p className="wb-caption">
          <strong>{run.resolved.model.name} · {run.resolved.profile.name}</strong> · The notebook compares against pipeline baselines.
          {' '}The workbench evaluates {metricName((run.decision?.policy ?? run.resolved.binding.policy).metric)} for champion selection.
          {' '}A fitted rule in the report does not indicate live serving.
        </p>}
        <div className="wb-between"><p className="wb-caption">Isolated preview. Scripts and external resources are disabled.</p>
          <a className="btn secondary small" href={download} download><Download size={14} />Download HTML</a></div>
        <iframe className="wb-report" title="Isolated model card" sandbox="" src={url} referrerPolicy="no-referrer" />
      </Dialog>}
    </div>
  </Panel>
}

function ArtifactPins({ artifact }: { artifact: Artifact }) {
  return <Facts rows={[
    ['URI', <Value label="artifact URI" value={artifact.uri} />], ['Generation', <Value label="generation" value={artifact.generation} />],
    ['SHA-256', <Value label="SHA-256" value={artifact.sha256} />],
    ['Content type', artifact.contentType], ['Size', artifact.size.toLocaleString() + ' bytes'],
  ]} />
}

function Inventory({ run }: { run: Run }) {
  const [query, setQuery] = useState('')
  const { state } = useBoard()
  if (!run.receipt) return null
  const inventory = [...run.receipt.artifacts, ...run.priorRepairs ?? [], ...(run.repair ? [run.repair] : [])]
  const filtered = inventory.filter(a => a.path.toLowerCase().includes(query.toLowerCase()) || a.kind.toLowerCase().includes(query.toLowerCase()))
  return <Panel className="wb-artifacts" title="Artifact inventory" icon={FolderArchive} aside={<Badge>{inventory.length} objects</Badge>}>
    <div className="wb-pad wb-stack">
      <details>
        <summary>Browse registered objects</summary>
        <input type="search" value={query} onChange={event => setQuery(event.target.value)} aria-label="Search artifacts" placeholder="Filter by path or kind" />
        <div className="wb-inventory">{filtered.map(a => <details key={a.uri + '#' + a.generation}>
          <summary><span className="wb-code">{a.path}</span>{a === run.repair && ' · repaired'}</summary>
          <ArtifactPins artifact={a} />
          {(a.kind === 'card' || allowed(state, 'administrator', run)) &&
            <a href={artifactUrl(run.id, inventory.indexOf(a), true)} download className="btn secondary small">
              <Download size={14} />Download registered object
            </a>}
        </details>)}</div>
        {!filtered.length && <p>No matching artifacts.</p>}
      </details>
      <Export type="artifacts" id={run.id} scope={run} title="Inventory JSON" value={inventory} />
    </div>
  </Panel>
}

function Lineage({ run }: { run: Run }) {
  const { state } = useBoard()
  const source = state.runs.find(r => r.id === run.request.sourceRunId)
  const retry = state.runs.find(r => r.id === run.request.retryOf)
  if (!run.request.sourceRunId && !run.request.retryOf) return null
  return <Panel className="wb-lineage" title="Training lineage" icon={FileCode2}>
    <div className="wb-pad wb-stack">
      {source ? <>
        <p>Fresh training in {run.resolved.profile.name} follows the approved recipe from{' '}
          <a href={href('run', runLink(source))}>{source.resolved.profile.name} · {short(source.id)}</a>.
          The destination cohort and fitted model are independent.</p>
        <Diff left={source.resolved} right={run.resolved} leftName={source.resolved.profile.name} rightName={run.resolved.profile.name} />
      </> : run.request.sourceRunId && <p>Source details are unavailable to this account.</p>}
      {retry && <p>New attempt after <a href={href('run', runLink(retry))}>{short(retry.id)}</a>.</p>}
      <Export type="lineage" scope={run} id={run.id} title={run.request.sourceRunId ? 'Promotion lineage' : 'Retry lineage'}
        value={runEvidence(run).lineage} />
    </div>
  </Panel>
}

export function RunDetail({ run }: { run: Run }) {
  const { state } = useBoard()
  const status = summarize(run)
  const card = run.repair ?? run.receipt?.card
  const artifacts = run.receipt?.artifacts ?? []
  const index = run.repair ? artifacts.length + (run.priorRepairs?.length ?? 0) : artifacts.findIndex(a => a.uri === card?.uri && a.generation === card.generation)
  return <>
    <PageTitle title={run.resolved.model.name} subtitle={<>
      {run.resolved.profile.name} · {run.resolved.pipeline.name} · <Value value={run.id} display={short(run.id)} label="run ID" />
    </>}>
      {current(state, run) && <Badge tone="good" icon={Crown}>Current champion</Badge>}
      <span role="status"><Badge tone={status.tone}>{status.label}</Badge></span>
      {allowed(state, 'contributor', run) && <a href={href('train', { model: run.model, environment: run.environment, id: run.resolved.pipeline.id })}
        className="btn secondary">New run</a>}
    </PageTitle>
    <WorkflowStatus run={run} />
    <RunSections run={run} hasCard={!!card && index >= 0} />
    <div className="wb-run-layout">
      <div className="wb-stack">
        {run.pendingGate === 'training' && <ResourcesPanel resolved={run.resolved} spec={run.request} id={run.id} />}
        <Performance run={run} />
        <Lineage run={run} />
        {!run.receipt && <Execution run={run} />}
        {run.pendingGate !== 'training' && <ResourcesPanel resolved={run.resolved} spec={run.request} id={run.id} />}
      </div>
      <div className="wb-stack">
        <Handoff run={run} />
        <DecisionActions run={run} />
        {card && index >= 0 ? <CardPreview key={card.uri + '#' + card.generation} run={run} card={card} index={index} /> :
          run.receipt && <><Notice tone="warn">No registered model card for this run. Inspect the artifact inventory and card requirement.</Notice><ReportRepair run={run} /></>}
        {run.receipt && <Execution run={run} />}
        <Inventory run={run} />
        <Timeline run={run} />
      </div>
    </div>
  </>
}
