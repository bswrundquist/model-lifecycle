import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, CheckCircle2, CircleAlert, ClipboardCheck, Play, SlidersHorizontal } from 'lucide-react'
import { Button, Field, PageTitle, useAction } from '../components/ui'
import type { Binding, Overrides, RequestSpec, Review, Run } from '../corporate'
import { declaredRule, describeRule } from '../operatingRules'
import { RuleEditor, suggestedRule } from './OperatingRule'
import { request } from './api'
import { useBoard } from './context'
import { matchesPublication } from './bindingOptions'
import { allowed, inScope, labelFor, relatedRetraining, reviewChange, runLink, settingsIssue, summarize } from './lifecycle'
import { go, href } from './navigation'
import { Badge, Facts, Notice, Panel, readable, short, Value } from './primitives'
import { SplitRoles } from './Data'
import { RuntimeHistory } from './RuntimeHistory'
import { Diff, Export, PolicyFacts, ResourcesPanel } from './ResourcesPanel'
import './run-workflows.css'

function EarlierRequest({source,environment}: {source: Run; environment: string}) {
  const { state } = useBoard()
  const match = relatedRetraining(state,source,environment)
  return match ? <Notice tone="warn">
    This source already has a request in {labelFor(state,environment)}.{' '}
    <a href={href('run',runLink(match))}>{short(match.id)} · {summarize(match).label}</a>.
    {' '}Another request requires a separate {state.mode === 'cloud' ? 'billable Vertex job' : 'fit'}.
  </Notice> : null
}

function ReviewRun({ review, source, edit }: { review: Review; source?: Run; edit: (deadline?: number) => void }) {
  const { command, state } = useBoard()
  const action = useAction()
  const r = review.resolved
  const scope = review.request
  const needsApproval = r?.binding.policy.approvals.includes('training')
  const existing = state.runs.find(run => run.id === review.runId)
  const changed = !existing && reviewChange(state, review)
  const ready = !!r && review.ready && !changed
  const suggestion = review.runtimeHistory?.suggestedTimeoutSeconds
  const destination = r && r.profile.name + ' · ' + r.settings.project + ' / ' + r.settings.region
  const title = source ? 'Retrain in ' + labelFor(state, scope.environment) : scope.retryOf ? 'Retry training' : 'Start training'
  function launch() {
    if (!r || !ready || action.busy || existing) return
    void action.run(async () => {
      // Keep the accepted request key stable across repeat clicks and ambiguous responses.
      const run = await command({
        action: 'launch', runId: review.runId, key: 'start-' + review.runId, request: scope, hash: r.hash,
      })
      go('run', runLink(run))
    })
  }
  return <>
    <PageTitle title="Review training" subtitle={scope.model + ' · ' + labelFor(state, scope.environment)}>
      {!existing && <Button icon={ArrowLeft} disabled={action.busy} onClick={() => edit()}>Edit request</Button>}
    </PageTitle>
    <Panel title="Preflight" icon={ClipboardCheck}
      aside={<Badge tone={existing || ready ? 'good' : 'bad'}>{existing ? 'Request accepted' : ready ? 'Ready for submission' : 'Blocked'}</Badge>}>
      <div className="wb-pad wb-stack">
        {review.checks.map((check, index) => <div className="wb-check" key={index}>
          <Badge tone={check.status === 'verified' ? 'good' : check.status === 'failed' ? 'bad' : 'warn'}
            icon={check.status === 'verified' ? CheckCircle2 : CircleAlert}>{readable(check.status)}</Badge>
          <div><strong>{check.name}</strong><p className="wb-muted">{check.detail}</p></div>
        </div>)}
        {!review.ready && <Notice tone="bad">Resolve the failed checks before training.
          {' '}<a href={href('resources', scope)}>Review resources</a> · <a href={href('pipelines', scope)}>Check pipelines</a>
        </Notice>}
        {review.recommendation && <Notice>{review.recommendation}
          {suggestion && ready && !existing && (r?.binding.allowOverrides.includes('timeoutSeconds') ?
            <div className="wb-actions">
              <Button small disabled={action.busy} onClick={()=>edit(suggestion)}>Edit with {suggestion} s deadline</Button>
              <span>Review the change before submitting.</span>
            </div> : ' A binding administrator can change the deadline.')}
        </Notice>}
        {review.runtimeHistory && <RuntimeHistory history={review.runtimeHistory} scope={scope} />}
      </div>
    </Panel>
    {r && <>
      <Panel title={r.model.name} aside={<Badge tone="info">{r.profile.name}</Badge>}>
        <div className="wb-pad wb-stack">
          <div className="wb-columns">
            <Facts rows={[
              ['Run ID', <Value value={review.runId} label="run ID" />],
              ['Pipeline', r.pipeline.name + ' · v' + r.pipeline.revision],
              ['Source commit', <Value value={r.pipeline.commit} label="source commit" />],
              ['Trial budget', r.settings.budget + (r.pipeline.adapter === 'healthpipe-v1' ? ' · search.budget · excludes baseline fits' : '')],
              ['Compiled training limits', r.settings.cpu + ' CPU · ' + r.settings.memory + ' GiB'],
              ['Worker deadline', r.settings.timeoutSeconds + ' seconds'],
              ['Shared project limit', r.settings.concurrency + ' concurrent jobs in ' + r.settings.region],
              ['Feature selection', readable(r.settings.featureSet)],
              ...(r.settings.operatingRule ? [['Operating rule', describeRule(r.settings.operatingRule)] as [string,string]] : []),
            ]} />
            <Facts rows={[
              ['GCP project', <Value value={r.settings.project} label="GCP project" />],
              ['Region', <Value value={r.settings.region} label="region" />],
              ['Training identity', <Value value={r.settings.runner} label="service account" />],
              ['Dataset', r.dataset.id + ' · v' + r.dataset.revision + ' · ' + r.dataset.rows.toLocaleString() + ' rows'],
              ['Input manifest', <Value value={r.dataset.inputManifest} label="manifest URI" />],
              ['Archive', <Value value={r.archiveUri} label="archive URI" />],
            ]} />
          </div>
          {state.mode === 'local' && <p className="wb-caption">CPU and memory are compiled into the Vertex template. This local fit runs without Vertex resource enforcement.</p>}
          {r.settings.operatingRule && <p className="wb-caption">
            {r.model.task === 'binary' ? 'The pipeline uses the unrounded score and an inclusive cutoff. Automatic thresholds are selected on the destination threshold split before testing.' :
              'Predictions below the selected confidence are marked for review. The class order and final test set stay fixed.'}
          </p>}
          {source && <>
            {!existing && !review.request.retryOf && <EarlierRequest source={source} environment={scope.environment} />}
            <Notice>Fresh destination training uses the pinned recipe from{' '}
              <a href={href('run', runLink(source))}>{short(source.id)}</a>. The destination pipeline selects its own fitted model.</Notice>
            <Diff left={source.resolved} right={r} leftName={source.resolved.profile.name} rightName={r.profile.name} />
          </>}
          <p className="wb-caption">Approval gates · {r.binding.policy.approvals.map(readable).join(' · ') || 'None required'} · {r.binding.policy.requireCard ? 'Verified card required' : 'Card optional'}</p>
          <details><summary>Decision policy and required gates</summary><PolicyFacts policy={r.binding.policy} /></details>
          <Export type="preflight" value={review} scope={scope} title="Complete preflight JSON" id={review.runId} />
        </div>
      </Panel>
      <Panel title="Split assignment" icon={ClipboardCheck} aside={<Badge>{readable(r.dataset.split)}</Badge>}>
        <div className="wb-pad"><details><summary>Inspect split roles and counts</summary>
          <SplitRoles split={r.split} />
        </details></div>
      </Panel>
      <ResourcesPanel resolved={r} spec={scope} id={review.runId} />
    </>}
    {changed && <Notice tone="warn">{changed} Edit the request and review the latest settings before submission.</Notice>}
    {action.error && !existing && <Notice tone="bad">{action.error}
      {ready && ' If the response was interrupted, submit this same reviewed request again to recover it.'}</Notice>}
    <div className="wb-submit wb-review-submit">
      <div>
        <strong>{existing ? 'Request accepted' : !ready ? 'Review required' : needsApproval ?
          'Pretraining approval required' : state.mode === 'local' ? 'Local training' : 'Billable Vertex training'}</strong>
        <p className="wb-caption">{changed || (!ready ? 'Resolve the failed checks before training.' :
          destination + (existing ? '' : needsApproval ? ' · On hold until approved' : ' · New fit with caching disabled'))}</p>
      </div>
      {existing ? <a className="btn primary" href={href('run', runLink(existing))}>Open accepted request</a> :
        !ready ? <Button icon={ArrowLeft} onClick={()=>edit()}>Return to settings</Button> :
        <Button variant="primary" icon={Play} onClick={launch} disabled={action.busy}>
          {action.busy ? 'Submitting…' : needsApproval ? 'Request training approval' : title}
        </Button>}
    </div>
  </>
}

function SelectDestination({ binding, pinned }: { binding?: Binding; pinned: boolean }) {
  const { model, state, scope, route } = useBoard()
  return <div className="wb-columns">
    <Field label="Model">
      <select aria-label="Training model" value={model?.id ?? ''} disabled={pinned} required onChange={event => {
        const id = event.target.value
        const env = state.bindings.some(b => b.model === id && b.environment === scope.environment) ? scope.environment : undefined
        go('train', { model: id, environment: env })
      }}>
        <option value="" disabled>Choose a model</option>
        {state.models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
      </select>
    </Field>
    <Field label="Destination environment">
      <select value={scope.environment ?? ''} disabled={pinned || !model} required
        onChange={event => go('train', { model: model?.id, environment: event.target.value, id: route.id })}>
        <option value="" disabled>Choose environment</option>
        {state.profiles.map(p => <option key={p.id} value={p.id}>{p.name}
          {!state.bindings.some(b => b.model === model?.id && b.environment === p.id) ? ' · no binding' : ''}</option>)}
      </select>
    </Field>
    {model && !binding && <Notice tone="warn">Add an approved dataset and a model binding.
      {' '}<a href={href('resources', scope)}>Open settings</a>
    </Notice>}
  </div>
}

export function Train() {
  const { state, route, model, profile, scope, binding } = useBoard()
  const retry = route.retry ? state.runs.find(r => r.id === route.retry && inScope(r, scope)) : undefined
  const sourceId = route.source || retry?.request.sourceRunId
  const source = sourceId ? state.runs.find(r => r.id === sourceId && r.model === scope.model) : undefined
  const study = route.study && !sourceId && !retry ? state.runs.find(r => r.id === route.study && r.model === model?.id &&
    r.environment === profile?.id && r.ingestion === 'verified') : undefined
  const suggestion = study && suggestedRule(study, route.rule, route.cutoff, route.constraint)
  const [dataset, setDataset] = useState(retry?.resolved.dataset.id ?? (source ? undefined : route.dataset) ?? binding?.dataset ?? '')
  const [pipeline, setPipeline] = useState(source?.resolved.pipeline.id ?? retry?.resolved.pipeline.id ?? route.id ?? binding?.pipeline ?? '')
  const [overrides, setOverrides] = useState<Partial<Overrides>>(() => retry?.request.overrides ??
    (study && suggestion ? { ...study.request.overrides, operatingRule: suggestion } : {}))
  const [review, setReview] = useState<Review>()
  const pending = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => pending.current?.abort(), [])
  const action = useAction()
  const datasets = state.datasets.filter(d => inScope(d, scope) && d.task === model?.task && d.target === model?.target)
  const approved = datasets.find(d => d.id === dataset)
  const pipelines = approved ? state.pipelines.filter(p => matchesPublication(p, approved)) : []
  const selected = source?.resolved.pipeline ?? pipelines.find(p => p.id === pipeline)
  const settings = { ...state.defaults, ...profile?.settings, ...binding?.settings }
  const canRun = binding && allowed(state, 'contributor', binding)
  const issue = binding && selected && settingsIssue(binding, selected, settings, overrides, source)
  const reason = !model ? 'Choose the model to train.' : !binding ? 'A destination binding is required.' :
    !canRun ? 'Training requires contributor access in this environment.' :
      !approved ? 'Choose an approved destination dataset.' :
        source && selected?.split !== approved.split ? 'Choose an approved dataset matching the pinned split.' :
        !selected || selected.split !== approved.split ? 'Choose a pipeline that supports this task and split.' : issue
  const pinned = !!retry || !!source
  if (route.study && (!study || !suggestion || route.id !== study.resolved.pipeline.id || route.dataset !== study.resolved.dataset.id))
    return <Notice tone="bad">The referenced development result or rule is unavailable.
      {' '}<a href={href('train', scope)}>Start a separate request</a></Notice>
  if ((sourceId && !source) || (route.retry && !retry))
    return <Notice tone="bad">The requested source or attempt is unavailable. <a href={href('runs', scope)}>Open run history</a></Notice>
  function pageStart() {
    window.scrollTo(0, 0)
    document.getElementById('main-content')?.focus({ preventScroll: true })
  }
  if (review) return <ReviewRun review={review} source={source} edit={(deadline) => {
    if (deadline !== undefined) setOverrides(current => ({...current, timeoutSeconds:deadline}))
    setReview(undefined)
    pageStart()
  }} />
  function preflight() {
    if (!model || !profile || reason || action.busy || pending.current) return
    const controller = new AbortController()
    pending.current = controller
    void action.run(async () => {
      const spec: RequestSpec = {
        model: model.id, environment: profile.id, dataset,
        ...(source ? { sourceRunId: source.id } : { pipeline }),
        ...(retry ? { retryOf: retry.id } : {}),
        ...(Object.values(overrides).some(value => value !== undefined) ? { overrides } : {}),
      }
      try {
        const result = await request<Review>('preflight', spec,
          AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]))
        if (controller.signal.aborted) return
        setReview(result)
        pageStart()
      } catch (error) {
        if (!controller.signal.aborted) throw error
      } finally {
        if (pending.current === controller) pending.current = undefined
      }
    })
  }
  const native = selected?.adapter === 'healthpipe-v1'
  const legacy = selected?.adapter === 'legacy-v1'
  const minimum = native && selected.entryPoint.startsWith('advanced_') ? 3 : 1
  return <>
    <PageTitle title={source ? 'Retrain in ' + profile?.name : retry ? 'Retry training' : 'New training run'}
      subtitle="Choose inputs and settings. Preflight checks the exact request before submission." />
    {source && <Notice>Source recipe <a href={href('run', runLink(source))}>{short(source.id)}</a>
      {' '}from {source.resolved.profile.name}. Only the recipe and lineage carry forward. Inputs and assignments belong to {profile?.name}.</Notice>}
    {source && profile && !retry && <EarlierRequest source={source} environment={profile.id} />}
    {retry && <Notice>This is a new attempt linked to <a href={href('run', runLink(retry))}>{short(retry.id)}</a>.
      Review all current settings before fitting again.</Notice>}
    {study && <Notice>New training request from <a href={href('run', runLink(study))}>{short(study.id)}</a>.
      {' '}Review the current inputs and settings. This leaves the original fitted model and decision unchanged.
      {selected && approved && (study.resolved.pipeline.revision !== selected.revision ||
        study.resolved.pipeline.id !== selected.id || study.resolved.dataset.fingerprint !== approved.fingerprint) &&
        <p>The selected pipeline or population differs from the development results you inspected. Expect new predictions.</p>}
    </Notice>}
    <form className="wb-stack" onSubmit={event => { event.preventDefault(); preflight() }}>
      <Panel title="Training request">
        <fieldset disabled={action.busy} className="wb-pad wb-stack">
          <SelectDestination binding={binding} pinned={pinned} />
          {binding && <div className="wb-columns">
            <Field label="Approved dataset" help={approved ? approved.rows.toLocaleString() + ' rows · ' + readable(approved.split) + ' split · ' + approved.owner : undefined}>
              <select value={approved?.id ?? ''} disabled={!!retry} required onChange={e => {
                setDataset(e.target.value)
                const nextSplit = datasets.find(d => d.id === e.target.value)?.split
                if (!source && selected?.split !== nextSplit) {
                  setPipeline('')
                  setOverrides({ ...overrides, operatingRule: undefined })
                }
              }}>
                <option value="" disabled>Choose dataset</option>
                {datasets.map(d => <option value={d.id} key={d.id}>{d.id} · v{d.revision}</option>)}
              </select>
            </Field>
            <Field label="Pipeline version" help={selected ? selected.adapter + ' · ' + short(selected.commit) : undefined}>
              <select value={selected?.id ?? ''} required disabled={pinned} onChange={e => {
                setPipeline(e.target.value)
                if (pipelines.find(p => p.id === e.target.value)?.adapter !== 'healthpipe-v1')
                  setOverrides({ ...overrides, operatingRule: undefined })
              }}>
                <option value="" disabled>Choose compatible pipeline</option>
                {(source ? [source.resolved.pipeline] : pipelines).map(p => <option key={p.id} value={p.id}>{p.name} · v{p.revision}</option>)}
              </select>
            </Field>
          </div>}
        </fieldset>
      </Panel>
      {binding && <Panel title="Run settings" icon={SlidersHorizontal} aside={<Badge>{profile?.name} defaults</Badge>}>
        <fieldset disabled={action.busy} className="wb-pad wb-stack">
          <div className="wb-form-grid">
            <Field label="Trial budget" help={native ? 'Maps to search.budget. Minimum ' + minimum + '.' :
              legacy ? 'Legacy training requires one fit.' : 'Select a pipeline to check its budget.'}>
              <input type="number" min={minimum} max={10000} step={1} placeholder={String(settings.budget)}
                value={overrides.budget ?? ''} disabled={!binding.allowOverrides.includes('budget') || !selected}
                onChange={e => setOverrides({ ...overrides, budget: e.target.value === '' ? undefined : Number(e.target.value) })} />
            </Field>
            <Field label="Feature selection" help={source ? 'Frozen in the approved recipe.' : 'Uses the approved feature allowlist.'}>
              <select value={source?.resolved.settings.featureSet ?? overrides.featureSet ?? ''} disabled={!!source || !binding.allowOverrides.includes('featureSet')}
                onChange={e => setOverrides({ ...overrides, featureSet: e.target.value as Overrides['featureSet'] || undefined })}>
                <option value="">Inherit ({settings.featureSet})</option><option value="all">All allowed</option>
                <option value="partial">Partial</option><option value="weak">Weak</option>
              </select>
            </Field>
            <Field label="Deadline (seconds)" help="The worker requests cancellation.">
              <input type="number" min={30} max={86400} placeholder={String(settings.timeoutSeconds)}
                value={overrides.timeoutSeconds ?? ''} disabled={!binding.allowOverrides.includes('timeoutSeconds')}
                onChange={e => setOverrides({ ...overrides, timeoutSeconds: e.target.value === '' ? undefined : Number(e.target.value) })} />
            </Field>
          </div>
          {native && model && model.task !== 'regression' && <RuleEditor
            task={model.task}
            value={source ? declaredRule(model.task, source.resolved.config) : overrides.operatingRule}
            inherited={settings.operatingRule}
            onChange={operatingRule => setOverrides({ ...overrides, operatingRule })}
            locked={source ? 'The accepted recipe determines the rule. The destination selects its own automatic cutoff.' :
              !binding.allowOverrides.includes('operatingRule') ? 'The binding locks this rule. An administrator can allow changes in Resources & settings.' : undefined}
          />}
          <div className="wb-meta">
            <span>Compiled limits <strong>{settings.cpu} CPU · {settings.memory} GiB</strong></span>
            <span>Shared jobs <strong>{settings.concurrency}</strong></span>
            <span>Retries <strong>{settings.retries}</strong></span>
            <a href={href('resources', scope)}>Review limits and permissions</a>
          </div>
          <p className="wb-caption">Blank controls inherit the displayed defaults. The model binding determines which settings can change.</p>
          {Object.values(overrides).some(v => v !== undefined) &&
            <div><Button small onClick={() => setOverrides({})}>Use inherited settings</Button></div>}
        </fieldset>
      </Panel>}
      {reason && <Notice tone="warn">{reason} {binding && <a href={href('resources', scope)}>Check resources and access</a>}
        {retry && <>{' · '}<a href={href('train', scope)}>Start a separate request</a></>}</Notice>}
      {action.error && <Notice tone="bad">{action.error}</Notice>}
      {action.busy && <div role="status"><Notice>
        Checking the destination, inputs and pipeline in {profile?.name}. This review starts no training.
        You can stop waiting and keep your settings.
      </Notice></div>}
      <div className="wb-actions wb-end">
        {action.busy ? <Button onClick={() => pending.current?.abort()}>Stop waiting</Button> :
          <a href={href(model ? 'overview' : 'portfolio', scope)} className="btn secondary">Cancel</a>}
        <Button type="submit" variant="primary" icon={ArrowRight} disabled={!!reason || action.busy}>
          {action.busy ? 'Checking request…' : 'Review training'}
        </Button>
      </div>
    </form>
  </>
}
