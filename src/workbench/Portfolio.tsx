import { useState } from 'react'
import {
  Activity, ArrowRight, ArrowUpRight, BriefcaseBusiness, CheckCircle2, CircleAlert, CircleDot, Crown,
  FileCheck2, FolderKanban, GitCompareArrows, Layers, Play, Plus, Radar, TrendingUp, Workflow, type LucideIcon,
} from 'lucide-react'
import { Button, Empty, PageTitle, SearchBox } from '../components/ui'
import type { Model, Run, State } from '../corporate'
import { useBoard } from './context'
import {
  active, allowed, blocked, champion, current, inScope, labelFor, metricName, needsDecision, openIssue,
  runFilters, runLink, scoreFor, summarize, tasks, waitingReview,
} from './lifecycle'
import { go, href, type Scope } from './navigation'
import { Badge, date, Facts, metric, Notice, Panel, readable, short, Value } from './primitives'
import { ResourcesPanel } from './ResourcesPanel'
import { PromotionPath } from './Promotions'

export function StartLink({ scope, compact }: { scope: Scope; compact?: boolean }) {
  const { state } = useBoard()
  const bindings = state.bindings.filter(b => inScope(b, scope))
  return bindings.some(b => allowed(state, 'contributor', b)) ?
    <a className={'btn primary' + (compact ? ' small' : '')} href={href('train', scope)}>
      <Play size={compact ? 13 : 15} />New run
    </a> : bindings.length === 0 ?
      <a href={href('resources', scope)} className="btn secondary">Configure resources</a>
      : <small className="wb-muted">Training requires contributor access.</small>
}

function Counts({ runs, scope }: { runs: Run[]; scope: Scope }) {
  const { state } = useBoard()
  const items: [string, number, LucideIcon, string, string][] = [
    ['Champions', state.champions.filter(c => inScope(c, scope)).length, Crown, 'good', href('runs', { ...scope, filter: 'champions' })],
    ['Active runs', runs.filter(active).length, Activity, 'info', href('runs', { ...scope, filter: 'active' })],
    ['Pending approvals', runs.filter(waitingReview).length, FileCheck2, 'warn', href('promotions', { ...scope, filter: 'approvals' })],
    ['Needs attention', runs.filter(r => openIssue(runs, r)).length, CircleAlert, 'bad', href('runs', { ...scope, filter: 'blocked' })],
  ]
  return <div className="wb-counts">
    {items.map(([title, count, Icon, tone, url]) => <a key={title} href={url}>
      <span className={'wb-tile wb-' + (count ? tone : 'neutral')}><Icon size={20} /></span>
      <span><strong>{count.toLocaleString()}</strong><small>{title}</small></span>
      <ArrowUpRight size={15} />
    </a>)}
  </div>
}

function ChampionCell({ model, environment }: Required<Scope>) {
  const { state } = useBoard()
  const scope = { model, environment }
  const c = champion(state, scope)
  if (c) {
    const run = state.runs.find(r => r.id === c.runId && inScope(r, scope))
    const metricId = run?.decision?.policy.metric
    return <a href={href('run', { ...scope, id: c.runId })} className="wb-cell-link">
      <Badge tone="good" icon={Crown}>Rev {c.revision}</Badge>
      <small>{run && metricId ? metricName(metricId) + ' ' + metric(scoreFor(run)) : short(c.runId)}</small>
    </a>
  }
  const bound = state.bindings.some(b => inScope(b, scope))
  if (!bound) return <span className="wb-muted">No binding</span>
  return <a className="wb-lighter-link" href={href('overview', scope)}>No champion</a>
}

function Latest({ run }: { run?: Run }) {
  const { state } = useBoard()
  if (!run) return <span className="wb-muted">No runs</span>
  const decision = run.decision
  const result = decision?.comparisons.find(c => c.kind === 'champion')
  const status = summarize(run)
  return <a className="wb-cell-link" href={href('run', runLink(run))}>
    {result && decision ? <>
      <strong>{metricName(decision.policy.metric)} {metric(result.candidate)}</strong>
      <small>{result.outcome === 'tied' ? 'Tied with rev ' + decision.incumbentRevision :
        result.improvement != null ? metric(result.improvement, true) + ' vs rev ' + decision.incumbentRevision +
          (result.outcome === 'improved but below margin' ? ' · below margin' : '') :
          readable(result.outcome)}</small>
    </> : <Badge tone={status.tone}>{status.label}</Badge>}
    <small>{labelFor(state, run.environment)} · {date(run.createdAt).split(',')[0]}</small>
  </a>
}

function NextStep({ runs, model }: { runs: Run[]; model: Model }) {
  const { state, profile } = useBoard()
  const scope = { model: model.id, environment: profile?.id }
  const latest = runs[0]
  const review = runs.find(waitingReview)
  const eligible = runs.find(needsDecision)
  const activeRuns = runs.filter(active)
  const target = review || activeRuns[0] || eligible || latest
  if (target && (review || activeRuns.length || eligible || blocked(target))) {
    const label = review ? 'Review ' + labelFor(state, review.environment)
      : activeRuns.length ? activeRuns.length + ' active' : eligible ? 'Review result' : 'Resolve issue'
    return <a className="wb-inline" href={href('run', runLink(target))}>{label}<ArrowRight size={14} /></a>
  }
  const bindings = state.bindings.filter(b => inScope(b, scope))
  const writable = bindings.find(b => allowed(state, 'contributor', b))
  const train = !latest && !!writable
  const env = scope.environment ?? (train ? writable.environment : bindings[0]?.environment)
  return <a className="wb-inline" href={href(train ? 'train' : 'overview', { model: model.id, environment: env })}>
    {train ? 'New run' : 'Overview'}<ArrowRight size={14} />
  </a>
}

const match = (query: string, ...fields: (string | undefined)[]) =>
  fields.some(value => value?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))

function visibleModels(state: State, environment?: string) {
  if (!environment) return state.models
  const ids = new Set<string>()
  for (const b of state.bindings) if (b.environment === environment) ids.add(b.model)
  for (const r of state.runs) if (r.environment === environment) ids.add(r.model)
  return state.models.filter(m => ids.has(m.id))
}

export function Families() {
  const { state, profile } = useBoard()
  const [query, setQuery] = useState('')
  const environment = profile?.id
  const groups = new Map<string, Model[]>()
  for (const model of visibleModels(state, environment)) {
    if (!model.family) continue
    const members = groups.get(model.family) ?? []
    members.push(model)
    groups.set(model.family, members)
  }
  // Search finds whole families, keeping the membership counts intact.
  const families = [...groups].filter(([name, members]) =>
    match(query, name) || members.some(m => match(query, m.name, m.id, m.owner, m.target))
  ).sort(([a], [b]) => a.localeCompare(b))
  return <>
    <PageTitle title="Model families" subtitle={profile
      ? 'Browse related models in ' + profile.name + ' and compare their champions.'
      : 'Browse related models and compare their champions across environments.'}>
      <SearchBox placeholder="Search families or models" value={query} set={setQuery} />
    </PageTitle>
    {!families.length && <Panel><Empty title={query ? 'No matching families' : 'No families in view'}
      message={query ? 'Try a different family, model or owner.' : profile
        ? 'Choose another environment or view all environments.'
        : 'A family appears here when a model has a family name. You can still browse every model in Portfolio.'}>
      {query ? <Button onClick={() => setQuery('')}>Clear search</Button> : profile
        ? <a className="btn secondary" href={href('family')}>All environments</a>
        : <a className="btn secondary" href={href('portfolio')}>View portfolio</a>}
    </Empty></Panel>}
    {families.map(([name, members]) => <Panel key={name} icon={FolderKanban}
      title={<>{name} <span className="wb-count">{members.length}</span></>}
      aside={<a className="wb-inline" href={href('family', { id: name, environment })}
        aria-label={'View family ' + name}>View family <ArrowRight size={15} /></a>}>
      <ul className="wb-family-members">
        {members.map(m => <li key={m.id}>
          <a href={href('overview', { model: m.id, environment })}>
            <span><strong>{m.name}</strong><small>{tasks[m.task]} · {m.owner}</small></span>
            <span className="wb-muted">{m.target}</span>
            <ArrowRight size={16} aria-hidden="true" />
          </a>
        </li>)}
      </ul>
    </Panel>)}
  </>
}

export function Portfolio({ family }: { family?: string }) {
  const { state, profile } = useBoard()
  const scope = { environment: profile?.id }
  const [query, setQuery] = useState('')
  const [task, setTask] = useState('')
  const runs = state.runs.filter(r => inScope(r, scope))
  const profiles = profile ? [profile] : state.profiles
  const members = visibleModels(state, profile?.id).filter(m => !family || m.family === family)
  const models = members.filter(m => (!task || m.task === task) && match(query, m.id, m.name, m.owner, m.family, m.target))
  return <>
    <PageTitle title={family || 'Model portfolio'} subtitle={family ? 'Models in this family and their champions by environment.' : profile ?
      'Showing models in ' + profile.name + '. Choose a model to set the training destination.' :
      'Compare champions and review work across all environments.'}>
      {!family && allowed(state, 'administrator') && <a className="btn secondary" href={href('resources', { filter: 'new-model' })}>
        <Plus size={16} />Register model
      </a>}
      {family ? <a className="btn secondary" href={href('family', scope)}>All families</a> : <StartLink scope={scope} />}
    </PageTitle>
    {!family && <Counts scope={scope} runs={runs} />}
    <Panel title={<>Models <span className="wb-count">{models.length}</span></>} aside={
      <div className="wb-actions">
        <SearchBox placeholder="Search models or owners" value={query} set={setQuery} />
        <select value={task} aria-label="Filter by task" onChange={e => setTask(e.target.value)}>
          <option value="">All tasks</option>
          {Object.entries(tasks).map(([id, text]) => <option key={id} value={id}>{text}</option>)}
        </select>
      </div>
    }>
      {profile && !members.length ? <Empty title={'No models in ' + profile.name}
        message="Choose another environment to see models with a binding or run history there.">
        <a className="btn secondary" href={family ? href('family', { id: family }) : href('portfolio')}>All environments</a>
      </Empty> : !models.length ? <Empty title="No matching models" message="Change the search, task or environment filter.">
        <Button onClick={() => { setQuery(''); setTask('') }}>Clear search and task</Button>
      </Empty> :
        <div className="wb-table" tabIndex={0} role="region" aria-label="Portfolio table">
          <table className="wb-model-table">
            <thead><tr>
              <th>Model & owner</th>
              {profiles.map(p => <th key={p.id}>{p.name}</th>)}
              <th>Latest run</th>
              <th>Next step</th>
            </tr></thead>
            <tbody>{models.map(m => {
              const history = runs.filter(r => r.model === m.id)
              const Icon = m.task === 'binary' ? Radar : m.task === 'regression' ? TrendingUp : Layers
              return <tr key={m.id}>
                <td>
                  <a href={href('overview', { model: m.id, environment: profile?.id })} className="wb-model-link">
                    <span className="wb-tile"><Icon size={19} /></span>
                    <span><strong>{m.name}</strong><small>{tasks[m.task]}</small>
                      <small><BriefcaseBusiness size={12} /> {m.owner}</small></span>
                  </a>
                </td>
                {profiles.map(p => <td data-column={p.name} key={p.id}><ChampionCell model={m.id} environment={p.id} /></td>)}
                <td data-column="Latest run"><Latest run={history[0]} /></td>
                <td data-column="Next step"><NextStep model={m} runs={history} /></td>
              </tr>
            })}</tbody>
          </table>
        </div>}
    </Panel>
    {state.mode === 'local' && <p className="wb-caption">
      Local development uses the SQLite catalog. Synthetic results demonstrate the workflow only.
    </p>}
  </>
}

export function RunBadge({ run }: { run: Run }) {
  const status = summarize(run)
  return <Badge tone={status.tone} icon={status.tone === 'good' ? CheckCircle2 : CircleDot}>{status.label}</Badge>
}

function History({ runs, state }: { runs: Run[]; state: State }) {
  return <div className="wb-table" role="region" aria-label="Run history" tabIndex={0}>
    <table className="wb-run-table">
      <thead><tr><th>Run</th><th>Environment</th><th>Status</th><th>Score</th><th>vs champion</th><th>Requested</th></tr></thead>
      <tbody>{runs.map(r => {
        const comp = r.decision?.comparisons.find(c => c.kind === 'champion')
        return <tr key={r.id}>
          <td><a href={href('run', runLink(r))}>{r.resolved.model.name}</a>
            <small>{r.resolved.pipeline.name}</small><small className="wb-code" title={r.id}>{short(r.id)}</small></td>
          <td data-column="Environment">{labelFor(state, r.environment)}
            {r.request.sourceRunId && <small>Retrain</small>}</td>
          <td data-column="Status"><RunBadge run={r} />
            {current(state, r) && <small><Crown size={13} /> Current champion</small>}</td>
          <td data-column="Score">{r.receipt ? <>
            <Value label="exact score" value={scoreFor(r)} display={metric(scoreFor(r))} />
            <small>{metricName((r.decision?.policy ?? r.resolved.binding.policy).metric)}</small>
          </> : '—'}</td>
          <td data-column="vs champion">{comp ? <>
            {comp.improvement != null && <strong>{metric(comp.improvement, true)}</strong>}
            <small>{readable(comp.outcome)}</small>
          </> : '—'}</td>
          <td data-column="Requested">
            <time dateTime={r.createdAt}>{date(r.createdAt)}</time>
            <small><Value label="requester identity" mono={false} value={r.actor}
              display={r.actor === state.actor ? 'You' : short(r.actor)} /></small>
          </td>
        </tr>
      })}</tbody>
    </table>
  </div>
}

export function RunList() {
  const { state, route, scope } = useBoard()
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const filters = { ...runFilters, champions: { label: 'Current champions', matches: (run: Run) => current(state, run) } }
  const status = route.filter && Object.hasOwn(filters, route.filter) ? route.filter : ''
  const setStatus = (filter: string) => {
    setPage(0)
    go('runs', { ...scope, filter })
  }
  const runs = state.runs.filter(r => inScope(r, scope)
    && (!status || (status === 'blocked' ? openIssue(state.runs, r) : filters[status as keyof typeof filters].matches(r)))
    && match(query, r.id, r.model, r.resolved.model.name, r.resolved.pipeline.name, r.operationId, r.actor, r.receipt?.selectedModel.family))
  const pageSize = 20
  const last = Math.max(0, Math.ceil(runs.length / pageSize) - 1)
  const index = Math.min(page, last)
  return <>
    <PageTitle title="Runs & comparisons" subtitle="Select a run to inspect its job, decision and model card.">
      <StartLink scope={scope} />
    </PageTitle>
    <Panel title={<>Run history <span className="wb-count">{runs.length}</span></>} aside={<div className="wb-actions">
      <SearchBox placeholder="Search model, run or actor" value={query} set={value => { setPage(0); setQuery(value) }} />
      <select aria-label="Run status" value={status} onChange={e => setStatus(e.target.value)}>
        <option value="">All statuses</option>
        {Object.entries(filters).map(([id, f]) => <option key={id} value={id}>{f.label}</option>)}
      </select>
    </div>}>
      {runs.length > 0 ? <History runs={runs.slice(index * pageSize, (index + 1) * pageSize)} state={state} /> :
        <Empty title={query || status ? 'No matching runs' : 'No runs yet'} icon={Workflow}
          message={query || status ? 'Try another search or status.' : 'Select an approved dataset and pipeline to review your first run.'}>
          {query || status ? <Button onClick={() => { setStatus(''); setQuery('') }}>Clear filters</Button> : <StartLink scope={scope} />}
        </Empty>}
      {last > 0 && <div className="wb-pager">
        <Button small onClick={() => setPage(index - 1)} disabled={!index}>Previous</Button>
        Page {index + 1} of {last + 1}
        <Button small onClick={() => setPage(index + 1)} disabled={index >= last}>Next</Button>
      </div>}
    </Panel>
  </>
}

function ScoreChart({ runs }: { runs: Run[] }) {
  const latest = runs.find(run => run.receipt && scoreFor(run) != null)
  if (!latest?.receipt) return null
  const policy = latest.decision?.policy ?? latest.resolved.binding.policy
  const samples = runs.filter(r => r.receipt?.basis.id === latest.receipt?.basis.id
    && (r.decision?.policy ?? r.resolved.binding.policy).metric === policy.metric && scoreFor(r) != null)
    .slice(0, 12).reverse()
  if (samples.length < 2) return null
  const values = samples.map(r => scoreFor(r)!)
  const low = Math.min(...values)
  const high = Math.max(...values)
  const padding = high === low ? Math.max(.01, Math.abs(high) * .1) : (high - low) * .25
  const bottom = low - padding
  const range = high - low + padding * 2
  const points = values.map((v, index) => ({
    x: 84 + (index / (values.length - 1)) * 580,
    y: 137 - (v - bottom) / range * 116,
  }))
  return <Panel title={metricName(policy.metric) + ' by run'} icon={TrendingUp}
    aside={<small>{policy.direction === 'maximize' ? 'Higher' : 'Lower'} is better</small>}>
    <div className="wb-chart">
      <svg viewBox="0 0 700 180" role="group" aria-label="Candidate scores in request order">
        {[0, 0.5, 1].map(ratio => <g key={ratio}>
          <text x="68" y={142 - ratio * 116} textAnchor="end">{metric(bottom + ratio * range)}</text>
          <line x1={78} x2={680} y1={137 - ratio * 116} y2={137 - ratio * 116} />
        </g>)}
        <polyline points={points.map(p => p.x + ',' + p.y).join(' ')} />
        {points.map(({ x, y }, i) => <a key={samples[i].id} href={href('run', runLink(samples[i]))}
          aria-label={'Run ' + (i + 1) + ' score ' + values[i]}>
          <title>{date(samples[i].createdAt) + ' · ' + values[i]}</title>
          <circle cx={x} cy={y} r={5} /><text x={x} y={164} textAnchor="middle">{i + 1}</text>
        </a>)}
      </svg>
      <p className="wb-caption">Latest {samples.length} candidates on the same evaluation basis, oldest first. Select a point to open its run.</p>
    </div>
  </Panel>
}

function InspectChampion({ run }: { run: Run }) {
  if (run.resolved.pipeline.adapter !== 'healthpipe-v1' || run.ingestion !== 'verified' || !run.receipt) return null
  const task = run.resolved.model.task
  const value = task === 'binary' ? run.receipt.metrics.threshold :
    task === 'multiclass' ? run.receipt.metrics.min_confidence : undefined
  const name = task === 'binary' ? 'Compare thresholds' :
    task === 'multiclass' ? 'Compare confidence cutoffs' : 'Verify metrics'
  const label = task === 'binary' ? 'Fitted cutoff' : 'Minimum confidence'
  return <div className="wb-meta">
    {value != null && <span>{label} <Value label={label} value={value} display={value > 1 ? 'No alerts' : metric(value)} /></span>}
    <a className="wb-inline" href={href('run', { ...runLink(run), filter: 'thresholds' })}>
      {name}<ArrowRight size={14} aria-hidden="true" />
    </a>
  </div>
}

export function Overview({ model }: { model: Model }) {
  const { state, scope, profile, binding } = useBoard()
  const runs = state.runs.filter(r => inScope(r, scope))
  const latest = runs[0]
  const c = profile ? champion(state, { model: model.id, environment: profile.id }) : undefined
  const incumbent = runs.find(r => r.id === c?.runId)
  const comparison = latest?.decision?.comparisons.find(item => item.kind === 'champion')
  return <>
    <PageTitle title={model.name} subtitle={model.purpose}>
      <a className="btn secondary" href={href('runs', scope)}><GitCompareArrows size={16} />View all runs</a>
      <StartLink scope={scope} />
    </PageTitle>
    <div className="wb-meta">
      <Badge>{tasks[model.task]}</Badge>
      {model.family && <a href={href('family', { id: model.family, environment: scope.environment })}>{model.family}</a>}<span>{model.owner}</span>
      <span>Target <code>{model.target}</code></span>{model.horizon != null && <span>{model.horizon} days</span>}
      {model.population && <span>{model.population}</span>}
    </div>
    {!binding && <Notice tone="warn">No environment binding is configured. <a href={href('resources', scope)}>Add a binding</a></Notice>}
    <div className="wb-columns">
      <Panel title="Current champion" icon={Crown} aside={c && <Badge tone="good">Revision {c.revision}</Badge>}>
        {incumbent && c ? <div className="wb-pad wb-stack">
          <div className="wb-stat">
            <strong>{metric(scoreFor(incumbent))}</strong>
            {metricName((incumbent.decision?.policy ?? incumbent.resolved.binding.policy).metric)}
          </div>
          <Facts rows={[
            ['Selected model', incumbent.receipt?.selectedModel.family],
            ['Accepted', date(c.at)],
            ['Run', <a href={href('run', runLink(incumbent))}>{short(incumbent.id)}</a>],
          ]} />
          <InspectChampion run={incumbent} />
        </div> : <div className="wb-pad wb-stack">
          <h3>{c ? 'Champion evidence unavailable' : 'No champion yet'}</h3>
          <p className="wb-muted">{c ? 'Open the champion record to check its history.' :
            'The first candidate must pass the absolute quality, data and card gates. There is no improvement to measure yet.'}</p>
          {c && <a href={href('run', { ...scope, id: c.runId })}>Open champion</a>}
        </div>}
      </Panel>
      <Panel title="Latest run" icon={Activity} aside={latest && <RunBadge run={latest} />}>
        <div className="wb-pad wb-stack">
          {latest ? <>
            {latest.receipt && <div className="wb-stat">
              <strong>{metric(scoreFor(latest))}</strong>{metricName((latest.decision?.policy ?? latest.resolved.binding.policy).metric)}
            </div>}
            <p>{comparison?.outcome === 'no baseline' && latest.accepted ?
              'First champion · passed the absolute gates without an incumbent.' :
              comparison ? [comparison.improvement == null ? '' :
              metric(comparison.improvement, true) + ' vs champion revision ' + latest.decision?.incumbentRevision,
              comparison.improvement == null ? comparison.reason : readable(comparison.outcome)].filter(Boolean).join(' · ') : latest.error || latest.timeline.at(-1)?.message}</p>
            <a href={href('run', runLink(latest))} className="wb-inline">
              {latest.pendingGate ? 'Review approval' : blocked(latest) ? 'Review issue' : 'Open run'}<ArrowRight size={15} />
            </a>
          </> : <><h3>Ready for a first run</h3>
            <p className="wb-muted">Review the approved inputs, execution identity and limits before starting.</p>
            <div><StartLink scope={scope} compact /></div></>}
        </div>
      </Panel>
    </div>
    <PromotionPath />
    <ScoreChart runs={runs} />
    {runs.length > 0 && <Panel title="Recent runs" aside={<a href={href('runs', scope)}>View history</a>}>
      <History runs={runs.slice(0, 5)} state={state} />
    </Panel>}
    <ResourcesPanel />
  </>
}
