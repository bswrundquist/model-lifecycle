import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowLeft, Boxes, Files, FolderKanban, ChartNoAxesCombined, ChevronRight, CircleUserRound, Cloud, CloudOff,
  Database, GitPullRequest, LayoutDashboard, LoaderCircle, LockKeyhole, Menu, RefreshCw, Server,
  Settings2, Workflow, type LucideIcon,
} from 'lucide-react'
import { Button, Empty, PageTitle, useAction } from '../components/ui'
import type { Command, DashboardResponse, DashboardSnapshot, Run, State } from '../corporate'
import { request, RequestError } from './api'
import { Context, useBoard } from './context'
import { active, allowed, inScope } from './lifecycle'
import { applyUpdate, dashboardPath } from './updates'
import { go, href, parseHash, titles, useRoute, type Section } from './navigation'
import { Badge, CopyValue, date, Dialog, Facts, Notice, Panel, Value } from './primitives'
import { Families, Overview, Portfolio, RunList } from './Portfolio'
import { DataPage } from './Data'
import { Models } from './Models'
import { RunDetail } from './RunDetail'
import { Train } from './Train'
import { Promotions } from './Promotions'
import { Pipelines, Resources } from './Configuration'
import { Find } from './Find'
import './workbench.css'

const desktop = location.hostname === '127.0.0.1'

function Access() {
  const { state } = useBoard()
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="wb-account" onClick={() => setOpen(true)}>
      <CircleUserRound size={23} aria-hidden="true" />
      <span><strong title={state.actor}>{state.actor.startsWith('accounts.google.com:') ? 'Google account' : state.actor}</strong><small>View permissions</small></span>
      <ChevronRight size={16} aria-hidden="true" />
    </button>
    {open && <Dialog close={() => setOpen(false)} title="Your permissions">
      <Facts rows={[
        ['Identity', <Value label="identity" value={state.actor} />],
        ['Dashboard', desktop ? 'This computer' : 'Hosted'],
        ['Access mode', state.mode === 'local' ? 'Local development' : desktop ? 'Google Cloud CLI and IAP' : 'Authenticated gateway'],
        ['API and worker', state.mode === 'local' ? 'This computer' : 'Cloud Run'],
        ['Training', state.mode === 'local' ? 'This computer' : 'Vertex AI'],
        ['Coordination', state.mode === 'local' ? 'SQLite on this computer' : 'Firestore'],
        ['Catalog', state.mode === 'local' ? 'Local SQLite' : <Value label="BigQuery catalog" value={state.catalog.project + '.' + state.catalog.dataset} />],
      ]} />
      <div className="wb-table"><table aria-label="Assigned roles">
        <thead><tr><th>Model</th><th>Environment</th><th>Role</th></tr></thead>
        <tbody>{state.roles.map((grant, index) => <tr key={index}>
          <td>{grant.model === '*' ? 'All' : grant.model}</td>
          <td>{grant.environment === '*' ? 'All' : grant.environment}</td><td>{grant.role}</td>
        </tr>)}</tbody>
      </table></div>
      <p className="wb-muted">A new role assignment needs an access administrator. Commands are checked again when they run.</p>
    </Dialog>}
  </>
}

function NavigationLinks({ close }: { close?: () => void }) {
  const { state, route, scope, model } = useBoard()
  const selector = close ? 'wb-menu-model' : 'wb-model'
  const selected = route.page === 'run' || route.page === 'train' ? 'runs' : route.page
  const pending = state.runs.filter(r => inScope(r, scope) && r.pendingGate).length
  const item = (page: Section, Icon: LucideIcon, label = titles[page] as string) => (
    <a href={href(page, page === 'portfolio' ? {} : page === 'family' ? { environment: scope.environment } : scope)}
       onClick={close} aria-current={selected === page ? 'page' : undefined}>
      <Icon size={17} aria-hidden="true" /><span>{label}</span>
      {page === 'promotions' && pending > 0 && <span className="wb-counter">{pending}</span>}
    </a>
  )
  return <nav aria-label="Workbench">
      {item('portfolio', LayoutDashboard)}
      {item('family', FolderKanban)}
      <div className="wb-selector">
        <label htmlFor={selector}>Model</label>
        <select id={selector} title={model?.name ?? 'All models'} value={model?.id ?? ''} onChange={event => {
          const id = event.target.value
          const keepPage = ['data', 'source', 'models', 'runs', 'promotions', 'resources', 'pipelines'].includes(route.page)
          const filter = keepPage && route.page !== 'resources' ? route.filter : undefined
          close?.()
          if (!id) return go(keepPage ? route.page : 'portfolio', { environment: scope.environment, filter })
          const bindings = state.bindings.filter(b => b.model === id)
          go(keepPage ? route.page : 'overview', { model: id, filter, environment: scope.environment
            ?? state.profiles.find(p => bindings.some(b => b.environment === p.id))?.id })
        }}>
          <option value="">All models</option>
          {state.models.map(m => <option value={m.id} key={m.id}>{m.name}</option>)}
        </select>
      </div>
      {model && item('overview', LayoutDashboard, 'Overview')}
      {item('models', Boxes)}
      {item('data', Database)}
      {item('runs', ChartNoAxesCombined)}
      {item('promotions', GitPullRequest, 'Promotions & approvals')}
      <div className="wb-nav-heading">Configuration</div>
      {item('source', Files)}
      {item('pipelines', Workflow)}
      {item('resources', Settings2)}
    </nav>
}

function Navigation() {
  return <aside className="wb-nav">
    <a href={href('portfolio')} className="wb-brand">
      <img width={35} height={35} src="/mark.svg" alt="" />Model Lifecycle
    </a>
    <NavigationLinks />
    <System />
  </aside>
}

function System() {
  const { state } = useBoard()
  return (
    <div className="wb-nav-bottom">
      <div className="wb-system">
        {state.mode === 'local' ? <Server size={16} /> : <Cloud size={16} />}
        {state.mode === 'local' ? 'Local workspace' : desktop ? 'Local app · GCP' : 'Google Cloud'}
      </div>
      <Access />
    </div>
  )
}

function MenuButton() {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  useEffect(() => {
    const wide = matchMedia('(min-width: 1001px)')
    wide.addEventListener('change', close)
    window.addEventListener('hashchange', close)
    return () => {
      wide.removeEventListener('change', close)
      window.removeEventListener('hashchange', close)
    }
  }, [close])
  return <>
    <button className="icon-btn wb-menu" type="button" onClick={()=>setOpen(true)}
      aria-label="Open navigation" aria-haspopup="dialog" aria-expanded={open}><Menu size={20}/></button>
    {open && <Dialog title="Model Lifecycle" close={close}>
      <div className="wb-drawer">
        <NavigationLinks close={close}/>
        <System />
      </div>
    </Dialog>}
  </>
}

function Header({ refreshing }: { refreshing: boolean }) {
  const { state, model, profile, scope, route, refresh } = useBoard()
  const fixed = ['train', 'run', 'overview'].includes(route.page)
  const family = route.page === 'family' && route.id
  const url = new URL(location.pathname, location.origin)
  url.hash = href(route.page, route)
  return <header className="wb-top">
    <div className="wb-crumbs">
      <MenuButton />
      {route.page !== 'portfolio' && <><a href={href('portfolio')}>Portfolio</a><ChevronRight size={14} /></>}
      {model && <><a href={href('overview', scope)}>{model.name}</a><ChevronRight size={14} /></>}
      {family && <><a href={href('family', { environment: scope.environment })}>Model families</a><ChevronRight size={14} /></>}
      <strong>{family ? 'Family overview' : route.page === 'train' && route.source ? 'Retrain' : titles[route.page]}</strong>
      <CopyValue value={url.href} label="page link" />
    </div>
    <div className="wb-actions">
      <Find />
      {state.sync.quarantined > 0 && <Badge tone="bad">{state.sync.quarantined} catalog conflicts</Badge>}
      {state.sync.pending > 0 && <Badge tone="warn" icon={Database}>{state.sync.pending} pending sync</Badge>}
      <button type="button" className="icon-btn" onClick={() => void refresh()} title="Refresh workspace"
        aria-label="Refresh workspace" disabled={refreshing}>
        <RefreshCw className={refreshing ? 'wb-spin' : ''} size={16} />
      </button>
      <label className="wb-environment">
        <span>{model ? 'Environment' : 'Environment filter'}</span>
        <select value={profile?.id ?? ''} disabled={route.page === 'train' && !!(route.source || route.retry)}
          title={route.page === 'train' && (route.source || route.retry) ? 'The linked request fixes the destination.' : undefined}
          onChange={event => {
          const latest = parseHash(location.hash)
          const page = latest.page === 'run' ? 'overview' : latest.page
          go(page, { model: latest.model, environment: event.target.value, filter: latest.filter,
            id: page === 'family' ? latest.id : undefined })
        }}>
          {(!model || !fixed || !profile) && <option value="">{model && fixed ? 'Choose environment' : 'All environments'}</option>}
          {state.profiles.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
        </select>
      </label>
    </div>
  </header>
}

function Startup() {
  const { state, refresh } = useBoard()
  const action = useAction()
  const admin = allowed(state, 'administrator')
  return <div className="wb-stack">
    <PageTitle title="Model portfolio" subtitle="Train candidates, review evidence and issue verified handoffs." />
    <Panel className="wb-setup">
      <div className="wb-mark"><Boxes size={28} /></div>
      <h2>{admin ? 'Set up your first model' : 'No models in view'}</h2>
      {admin ? <>
        <p>Connect a pipeline, select the approved dataset for each environment and set the champion rule.</p>
        <div className="wb-actions">
          <a className="btn primary" href={href('resources', { filter: 'import' })}>Import configuration</a>
          {state.mode === 'local' && <Button icon={Database} onClick={() => void action.run(async () => {
            await request('bootstrap?ack=1', {})
            await refresh()
          })} disabled={action.busy}>{action.busy ? 'Preparing synthetic data…' : 'Load synthetic workspace'}</Button>}
        </div>
        {state.mode === 'local' && <small>Local examples create synthetic populations and connect the reference pipelines. No training starts automatically.</small>}
      </> : <p>Ask your administrator for access to at least one model and environment.</p>}
      {action.error && <Notice tone="bad">{action.error}</Notice>}
    </Panel>
  </div>
}

function View() {
  const { state, route, scope, model, profile } = useBoard()
  if ((route.model && !model) || (route.environment && !profile))
    return <Unavailable message="This model or environment is missing or outside your access." />
  switch (route.page) {
    case 'portfolio': return state.models.length ? <Portfolio /> : <Startup />
    case 'family': {
      if (!route.id && !route.model) return <Families />
      return route.id && state.models.some(m => m.family === route.id)
        ? <Portfolio family={route.id} />
        : <Unavailable message="This family is missing or outside your access." />
    }
    case 'data': return <DataPage />
    case 'source': return <DataPage source />
    case 'models': return <Models />
    case 'train': return <Train />
    case 'overview': return model ? <Overview model={model} /> : <Portfolio />
    case 'runs': return <RunList />
    case 'promotions': return <Promotions />
    case 'pipelines': return <Pipelines />
    case 'resources': return <Resources />
    case 'run': {
      const run = state.runs.find(r => r.id === route.id && inScope(r, scope))
      return run ? <RunDetail run={run} /> :
        <Unavailable message="The run could not be found in this model and environment. Check the link and your access." />
    }
  }
}

function Unavailable({ message }: { message: string }) {
  return <Panel><h1 className="sr-only">Record unavailable</h1><Empty title="Record unavailable" message={message} icon={LockKeyhole}>
    <a href={href('portfolio')} className="btn secondary"><ArrowLeft size={16} />Back to portfolio</a>
  </Empty></Panel>
}

function Connection({ children }: { children: ReactNode }) {
  return <main className="wb-start"><Panel className="wb-setup">
    <img width={44} height={44} src="/mark.svg" alt="" /><h1>Model Lifecycle</h1>
    {children}
  </Panel></main>
}

export default function Workbench() {
  const [state, setState] = useState<State>()
  const [error, setError] = useState<Error>()
  const [refreshing, setRefreshing] = useState(false)
  const [lastRead, setLastRead] = useState<string>()
  const sequence = useRef(0)
  const snapshot = useRef<DashboardSnapshot | undefined>(undefined)
  const requested = useRoute()
  // Older bookmarks identify a family through one of its members.
  const legacyFamily = requested.page === 'family' && requested.model
    ? state?.models.find(m => m.id === requested.model)?.family : undefined
  const route = legacyFamily
    ? { page: 'family' as const, environment: requested.environment, id: legacyFamily }
    : requested
  const refresh = useCallback(async (silent = false) => {
    const call = ++sequence.current
    if (!silent) setRefreshing(true)
    try {
      const previous = snapshot.current
      const update = await request<DashboardResponse>(dashboardPath(previous), undefined, AbortSignal.timeout(30_000))
      if (call !== sequence.current) return
      snapshot.current = applyUpdate(previous, update)
      setState(snapshot.current)
      setLastRead(new Date().toISOString())
      setError(undefined)
    } catch (cause) {
      if (call !== sequence.current) return
      if (cause instanceof RequestError && [401, 403].includes(cause.status)) {
        snapshot.current = undefined
        setState(undefined)
      }
      setError(cause instanceof Error ? cause : Error('The API did not respond.'))
    } finally {
      if (call === sequence.current) setRefreshing(false)
    }
  }, [])
  useEffect(() => {
    void refresh()
    const resume = () => { if (!document.hidden) void refresh(true) }
    document.addEventListener('visibilitychange', resume)
    return () => document.removeEventListener('visibilitychange', resume)
  }, [refresh])
  useEffect(() => {
    if (!state && error instanceof RequestError && [401, 403].includes(error.status)) return
    const interval = state && !error && (state.runs.some(active) || state.sync.pending) ? 3500 : 20000
    let timer = window.setTimeout(poll, interval)
    let done = false
    async function poll() {
      if (!document.hidden) await refresh(true)
      if (!done) timer = window.setTimeout(poll, interval)
    }
    return () => { done = true; clearTimeout(timer) }
  }, [state, refresh, error])
  // Filters and the threshold dialog share a location without remounting the
  // underlying table or run, losing keyboard focus or resetting the scroll.
  const locationKey = href(route.page, route.page === 'runs' || route.page === 'run' ? { ...route, filter: undefined } :
    route.page === 'source' && route.filter === 'monthly' ? { ...route, month: undefined, feed: undefined, id: undefined } : route)
  useEffect(() => {
    document.title = titles[route.page] + ' · Model Lifecycle'
    const main = document.getElementById('main-content')
    main?.focus({ preventScroll: true })
    window.scrollTo(0, 0)
  }, [locationKey, route.page])
  const command = useCallback(async (cmd: Command) => {
    try { return await request<Run>('command', cmd) }
    finally { await refresh(true) }
  }, [refresh])
  if (!state) return <div className="wb">
    <Connection>{error ? <>
      <Notice tone="bad">{error.message}</Notice>
      <Button icon={RefreshCw} disabled={refreshing} onClick={() => void refresh()}>Retry connection</Button>
    </> : <div role="status" className="wb-actions"><LoaderCircle className="wb-spin" size={16} />Opening workbench…</div>}</Connection>
  </div>
  const model = state.models.find(m => m.id === route.model)
  const environment = route.environment ?? (model && ['overview', 'train'].includes(route.page) ?
    state.profiles.find(p => state.bindings.some(b => b.model === model.id && b.environment === p.id))?.id : undefined)
  const profile = state.profiles.find(p => p.id === environment)
  const scope = { model: model?.id, environment }
  const binding = state.bindings.find(b => b.model === model?.id && b.environment === environment)
  return <Context.Provider key={JSON.stringify([state.actor, state.roles])} value={{ state, route, model, profile, scope, binding, command, refresh }}>
    <div className="wb wb-shell">
      <button type="button" className="skip-link" onClick={() => document.getElementById('main-content')?.focus()}>Skip navigation</button>
      <Navigation />
      <div className="wb-body">
        <Header refreshing={refreshing} />
        <main id="main-content" tabIndex={-1}>
          {error && <Notice tone="warn"><CloudOff size={14} /> Showing the last loaded state from {date(lastRead)}. {error.message}
            <Button small variant="text" disabled={refreshing} onClick={() => void refresh()}>Retry</Button></Notice>}
          {state.sync.quarantined > 0 && <Notice tone="bad">Catalog synchronization found conflicting events.
            An administrator must reconcile the quarantine. Decisions use the transactional revision.</Notice>}
          <div key={locationKey} className="wb-stack"><View /></div>
        </main>
      </div>
    </div>
  </Context.Provider>
}
