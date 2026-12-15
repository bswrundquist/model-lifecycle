import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight, Database, FileJson, GitBranch, History, Layers, Plus,
  Settings2, ShieldCheck, Upload, Workflow,
} from 'lucide-react'
import { Button, Empty, Field, PageTitle, SearchBox, useAction } from '../components/ui'
import type { Binding, Discovery, Model, Pipeline, State, Task } from '../corporate'
import { request } from './api'
import { useBoard } from './context'
import { allowed, inScope, labelFor, tasks } from './lifecycle'
import { go, href, type Scope } from './navigation'
import { Badge, date, Dialog, Facts, Notice, Panel, readable, short, Value } from './primitives'
import { Export, PolicyFacts, ResourcesPanel } from './ResourcesPanel'
import { PolicyEditor } from './PolicyEditor'
import { BindingEditor } from './BindingEditor'
import { writableDestinations } from './bindingOptions'

import { ConfigEditor, configOnly } from './ConfigEditor'
import type { Patch } from './configDiff'

const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 62)
function ModelForm({ close, edit }: { close: () => void; edit: (patch: Patch, id: string) => void }) {
  const { state } = useBoard()
  const [template, setTemplate] = useState('')
  const [name, setName] = useState('')
  const [identifier, setIdentifier] = useState<string>()
  const source = state.models.find(m => m.id === template)
  const id = identifier ?? slug(name)
  const used = state.models.some(m => m.id === id)
  const bindings = state.bindings.filter(b => b.model === template)
  return <Dialog close={close} title="Register model">
    <form className="wb-stack" onSubmit={event => {
      event.preventDefault()
      const form = new FormData(event.currentTarget)
      const field = (key: string) => String(form.get(key) ?? '').trim()
      const horizon = source?.horizon ?? (field('horizon') ? Number(field('horizon')) : undefined)
      const model: Model = {
        id, revision: 0, name, owner: field('owner'), purpose: field('purpose'),
        task: source?.task ?? field('task') as Task, target: source?.target ?? field('target'),
        family: field('family') || undefined, population: field('population') || undefined, horizon,
      }
      const config: Patch = { models: [model] }
      if (source) {
        config.bindings = bindings.map(b => ({
          ...b, id: id + '--' + b.environment, revision: 0, model: id, dataset: id + '--' + b.environment,
        }))
        config.datasets = bindings.map(b => ({
          ...state.datasets.find(d => d.id === b.dataset)!, id: id + '--' + b.environment, revision: 0, model: id,
        }))
      }
      edit(config, id)
    }}>
      <div className="wb-columns">
        <Field label="Model name"><input value={name} required onChange={e => setName(e.target.value)} /></Field>
        <Field label="Model ID" help={used ? 'That model ID is taken.' : 'Stable lowercase ID, separate from GCP projects.'}>
          <input required value={id} pattern="[a-z][a-z0-9\-]{0,61}" onChange={e => setIdentifier(e.target.value)} />
        </Field>
        <Field label="Owner or team"><input required name="owner" /></Field>
        <Field label="Family (optional)"><input name="family" /></Field>
      </div>
      <Field label="Purpose"><input required name="purpose" /></Field>
      <Field label="Intended population (optional)"><input name="population" /></Field>
      <Field label="Starting configuration" help="Use shared inputs only when this model is approved for the same destination publications.">
        <select value={template} onChange={event => setTemplate(event.target.value)}>
          <option value="">Independent task and data</option>
          {state.models.map(m => <option key={m.id} value={m.id}>Use bindings from {m.name}</option>)}
        </select>
      </Field>
      {source ? <Notice>{tasks[source.task]} · {source.target}. This adds {bindings.length} independent bindings referencing the same approved manifests, settings and pipelines. No patient rows or fitted models are copied.</Notice> :
        <div className="wb-columns">
          <Field label="Task"><select name="task">{Object.entries(tasks).map(([key, value]) =>
            <option key={key} value={key}>{value}</option>)}</select></Field>
          <Field label="Target column"><input name="target" required /></Field>
          <Field label="Horizon in days (optional)"><input name="horizon" type="number" min={1} /></Field>
        </div>}
      <div className="wb-actions wb-end"><Button type="submit" variant="primary" disabled={used} icon={ArrowRight}>Review model</Button></div>
    </form>
  </Dialog>
}

function ConnectionForm({ close, edit }: { close: () => void; edit: (patch: Patch) => void }) {
  const { state } = useBoard()
  const [repository, setRepository] = useState('')
  const [ref, setRef] = useState('')
  const [secretRef, setSecretRef] = useState('')
  const [source, setSource] = useState<Discovery>()
  const [entry, setEntry] = useState('')
  const [compiled, setCompiled] = useState(false)
  const [id, setId] = useState('')
  const action = useAction()
  const duplicate = state.pipelines.some(p => p.id === id)
  function reset() { setSource(undefined); setEntry(''); action.setError('') }
  return <Dialog title="Connect pipeline" close={close}>
    <Field label="Connection type">
      <select value={compiled ? 'template' : 'source'} onChange={event => { setCompiled(event.target.value === 'template'); reset() }}>
        <option value="source">Source repository</option><option value="template">Immutable compiled template</option>
      </select>
    </Field>
    <Field label="HTTPS Git repository" help="Use a repository URL without credentials.">
      <input type="url" value={repository} onChange={event => { setRepository(event.target.value); reset() }} placeholder="https://git.example.org/team/repository" />
    </Field>
    {!compiled && <>
      <div className="wb-columns">
        <Field label="Git ref"><input placeholder="HEAD" value={ref} onChange={event => { setRef(event.target.value); reset() }} /></Field>
        <Field label="Git secret reference (optional)"><input value={secretRef} onChange={event => { setSecretRef(event.target.value); reset() }} /></Field>
      </div>
      <div className="wb-actions">
        <Button disabled={!repository || action.busy} icon={GitBranch} onClick={() => void action.run(async () => {
          const result = await request<Discovery>('discover', { repository, ref: ref || undefined, secretRef: secretRef || undefined })
          setSource(result)
          setEntry(result.entries[0])
          setId(slug(result.entries[0]))
        })}>{action.busy ? 'Reading repository…' : 'Discover pipelines'}</Button>
      </div>
    </>}
    {action.error && <Notice tone="bad">{action.error}</Notice>}
    {(source || compiled) && <form className="wb-stack" onSubmit={event => {
      event.preventDefault()
      const data = new FormData(event.currentTarget)
      const field = (key: string) => String(data.get(key) ?? '').trim()
      const pipeline: Pipeline = {
        id, name: field('name'), revision: 0, repository, adapter: field('adapter') as Pipeline['adapter'],
        task: field('task') as Task, entryPoint: entry, split: field('split'), commit: source?.commit ?? field('commit'),
        ...(source ? { ref: ref || undefined, secretRef: secretRef || undefined } : { templateUri: field('templateUri'), templateSha256: field('templateSha256') }),
        trainImage: field('trainImage') || undefined, renderImage: field('renderImage') || undefined,
      }
      edit({ pipelines: [pipeline] })
    }}>
      {source ? <>
        <Facts rows={[['Resolved commit', <Value value={source.commit} label="source commit" />]]} />
        <Field label="Entry point">
          <select value={entry} onChange={e => { setEntry(e.target.value); setId(slug(e.target.value)) }}>
            {source.entries.map(value => <option value={value} key={value}>{value}</option>)}
          </select>
        </Field>
      </> : <>
        <Field label="Entry point"><input required value={entry} onChange={e => { setEntry(e.target.value); setId(slug(e.target.value)) }} /></Field>
        <Field label="Source commit"><input name="commit" required pattern="[a-f0-9]{40}" /></Field>
        <Field label="Template URI"><input name="templateUri" required /></Field>
        <Field label="Template SHA-256"><input name="templateSha256" required pattern="[a-f0-9]{64}" /></Field>
      </>}
      <div className="wb-columns" key={source ? entry : 'compiled'}>
        <Field label="Pipeline ID" help={duplicate ? 'Already registered. Choose another ID.' : undefined}>
          <input required value={id} onChange={e => setId(e.target.value)} /></Field>
        <Field label="Display name"><input name="name" required defaultValue={readable(entry)} /></Field>
        <Field label="Integration adapter"><select name="adapter"><option>healthpipe-v1</option><option>legacy-v1</option></select></Field>
        <Field label="Task"><select name="task" defaultValue={entry.includes('multiclass') ? 'multiclass' : entry.includes('regression') ? 'regression' : 'binary'}>
          {Object.entries(tasks).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
        </select></Field>
        <Field label="Split contract"><input name="split" required defaultValue={entry.includes('temporal') ? 'group_temporal' : 'group'} /></Field>
      </div>
      <Field label="Pinned trainer image"><input name="trainImage" required={state.mode === 'cloud'} placeholder="registry/path@sha256:…" /></Field>
      <Field label="Pinned renderer image"><input name="renderImage" placeholder="registry/path@sha256:…" /></Field>
      <Notice>Registration records this revision. Before training, run preflight with an approved dataset and the matching isolated runtime.</Notice>
      <Button type="submit" variant="primary" icon={ArrowRight} disabled={duplicate || !repository}>Review connection</Button>
    </form>}
  </Dialog>
}

function qualify(state: State, pipeline: Pipeline, scope: Scope) {
  return state.bindings.find(b => inScope(b, scope) && allowed(state, 'contributor', b)
    && state.datasets.some(d => d.id === b.dataset && d.task === pipeline.task && d.split === pipeline.split))
}

export function Pipelines() {
  const { state, scope, route } = useBoard()
  const [query, setQuery] = useState('')
  const [add, setAdd] = useState(false)
  const [config, setConfig] = useState<Patch>()
  const admin = allowed(state, 'administrator')
  const pipelines = state.pipelines.filter(p => (!route.id || route.id === p.id) && [p.id, p.name, p.entryPoint, p.commit, p.task, p.repository]
    .some(value => value.toLowerCase().includes(query.trim().toLowerCase())))
  return <>
    <PageTitle title="Pipeline connections" subtitle="Inspect source revisions, runtime contracts and observed qualification.">
      {admin && <Button variant="primary" icon={Plus} onClick={() => setAdd(true)}>Connect pipeline</Button>}
    </PageTitle>
    {route.id && <a href={href('pipelines', scope)} className="wb-inline">View all pipeline connections</a>}
    <Panel title={<>Integrations <span className="wb-count">{pipelines.length}</span></>}
      aside={<SearchBox placeholder="Search pipelines or commits" value={query} set={setQuery} />}>
      {!pipelines.length && <Empty title="No matching connections" message="Try another search or register a pinned pipeline." />}
      {pipelines.map(p => {
        const ready = state.runs.find(r => r.resolved.pipeline.id === p.id && r.resolved.pipeline.revision === p.revision &&
          r.resolved.pipeline.commit === p.commit && r.ingestion === 'verified' && inScope(r, scope))
        const binding = qualify(state, p, scope)
        return <details key={p.id} className="wb-connection" open={route.id === p.id}>
          <summary>
            <span className="wb-tile"><Workflow size={18} /></span>
            <span><strong>{readable(p.name)}</strong><small>{p.adapter} · v{p.revision} · {p.templateUri ? 'Pinned template' : 'Git source'}</small></span>
            <span>{tasks[p.task]}<small>{readable(p.split)}</small></span>
            <code title={p.commit}>{p.commit.slice(0, 10)}</code>
            <Badge tone={ready ? 'good' : 'neutral'}>{ready ? 'Verified run' : 'Preflight required'}</Badge>
          </summary>
          <div className="wb-stack">
            <Facts rows={[
              ['Connection ID', <Value label="integration ID" value={p.id} />],
              ['Repository', <Value label="repository" value={p.repository} />],
              ['Immutable commit', <Value label="commit" value={p.commit} />],
              ['Entry point', <Value label="entry point" value={p.entryPoint} />],
              ['Input mapping', p.adapter === 'healthpipe-v1' ? 'config_uri · run_id' : 'inputs_manifest · training_parameters'],
              ['Output mapping', p.adapter === 'healthpipe-v1' ? 'Archive · model card · notebook · bundle' : 'Challenger'],
              ['Verification', ready ? <a href={href('run', { model: ready.model, environment: ready.environment, id: ready.id })}>{short(ready.id)} · {ready.resolved.profile.name}</a> :
                'No verified archive in this view. Preflight checks compilation, task, split and destination.'],
            ]} />
            <div className="wb-actions">
              {binding ? <a className="btn primary small" href={href('train', { model: binding.model, environment: binding.environment, id: p.id })}>
                Review training in {labelFor(state, binding.environment)}
              </a> : <a href={href('resources', scope)}>Check matching data and access</a>}
              {admin && <Button small icon={Settings2} onClick={() => setConfig({ pipelines: [p] })}>Edit integration</Button>}
            </div>
            <Export type="configuration" id={p.id} scope={scope} value={{ pipelines: [p] }} title="Pipeline configuration JSON" />
          </div>
        </details>
      })}
    </Panel>
    {add && <ConnectionForm close={() => setAdd(false)} edit={patch => { setAdd(false); setConfig(patch) }} />}
    {config && <ConfigEditor initial={config} close={() => setConfig(undefined)} />}
  </>
}

function CatalogHistory() {
  const { state, scope, route } = useBoard()
  const focused = route.filter === 'catalog'
  const runId = focused ? route.id : undefined
  const opened = useRef(false)
  const [pages, setPages] = useState<string[]>([])
  type Event = {eventId: string; kind: string; id: string; action: string; actor: string; committedAt: string; revision: number}
  const [result, setResult] = useState<{ events: Event[]; cursor: string | null }>()
  const [kind, setKind] = useState(runId ? 'run' : '')
  const [queryText, setQueryText] = useState('')
  const [detail, setDetail] = useState<Event>()
  const events = result?.events.filter(e => [e.id, e.eventId, e.action, e.actor, e.kind].some(v =>
    v.toLowerCase().includes(queryText.trim().toLowerCase()))) ?? []
  const action = useAction()
  const load = (trail: string[] = []) => void action.run(async () => {
    const cursor = trail.at(-1)
    const query = new URLSearchParams()
    if (scope.model) query.set('model', scope.model)
    if (scope.environment) query.set('environment', scope.environment)
    query.set('limit', '20')
    if (kind) query.set('kind', kind)
    if (runId) query.set('id', runId)
    if (cursor) query.set('cursor', cursor)
    setResult(await request('history?' + query))
    setPages(trail)
    setQueryText('')
  })
  useEffect(() => {
    if (!opened.current && focused && allowed(state, 'viewer', scope)) {
      opened.current = true
      load()
    }
  }, [focused, scope, state])
  return <Panel title="Catalog history" icon={History} aside={
    <div className="wb-actions">
      {runId ? <a href={href('resources', { ...scope, filter: 'catalog' })}>All records</a> :
      <select aria-label="Catalog record type" value={kind} disabled={action.busy}
        onChange={e => { setKind(e.target.value); setResult(undefined); setQueryText(''); setPages([]); action.setError('') }}>
        <option value="">All records</option>
        {['model','profile','binding','pipeline','dataset','split','run','attempt','metric','evaluation','comparison','champion',
          'promotion','approval','artifact','handoff','audit','migration'].map(key =>
          <option key={key} value={key}>{readable(key)}</option>)}
      </select>}
      <Button small disabled={action.busy || !allowed(state, 'viewer', scope)} onClick={() => load()}>
        {action.busy ? 'Reading…' : result ? 'Reload latest' : 'Read history'}
      </Button>
    </div>}>
    <div className="wb-pad wb-stack">
      {runId && <p>Revisions for <a href={href('run', { ...scope, id: runId })}>{runId}</a></p>}
      <Facts rows={[
        ['Catalog project', <Value label="catalog project" value={state.catalog.project} />],
        ['Dataset', <Value label="catalog dataset" value={state.catalog.dataset} />],
        ['Location', <Value label="catalog location" value={state.catalog.location} />],
        ['Query billing', <Value label="query project" value={state.catalog.queryProject} />],
      ]} />
      <p className="wb-caption">{state.mode === 'local' ? 'Local SQLite projection' : 'BigQuery catalog'} · {state.sync.pending} pending · {state.sync.quarantined} conflicts</p>
      {!allowed(state, 'viewer', scope) && <Notice tone="warn">Choose a model and environment within your history permissions.</Notice>}
      {result && <>
        <SearchBox placeholder="Search this page of events" value={queryText} set={setQueryText} />
        {events.length ? <div className="wb-table"><table className="wb-catalog-table">
          <thead><tr><th>Committed</th><th>Record</th><th>Action</th><th>Actor</th><th>Revision</th></tr></thead>
          <tbody>{events.map(e => <tr key={e.eventId}>
            <td data-column="Committed">{date(e.committedAt)}</td><td data-column="Record"><Button small variant="text" onClick={() => setDetail(e)}>{e.kind}</Button><small>{short(e.id)}</small></td><td data-column="Action">{e.action}</td>
            <td data-column="Actor">{e.actor}</td><td data-column="Revision">{e.revision}</td>
          </tr>)}</tbody>
        </table></div> : <p>No matching catalog events in this view.</p>}
        {detail && <Dialog title="Catalog event" close={() => setDetail(undefined)} wide>
          <Facts rows={[
            ['Event ID', <Value label="event ID" value={detail.eventId} />],
            ['Record ID', <Value label="record ID" value={detail.id} />],
            ['Committed', date(detail.committedAt)],
          ]} />
          <Export scope={scope} type="catalog-event" id={detail.eventId} value={detail} />
          <pre tabIndex={0}>{JSON.stringify(detail, null, 2)}</pre>
        </Dialog>}
        {(pages.length > 0 || result.cursor) && <div className="wb-pager">
          <Button small disabled={action.busy || !pages.length} onClick={() => load(pages.slice(0,-1))}>Newer events</Button>
          <span role="status">Page {pages.length + 1}</span>
          <Button small disabled={action.busy || !result.cursor} onClick={() => result.cursor && load([...pages,result.cursor])}>Older events</Button>
        </div>}
      </>}
      {action.error && <Notice tone="bad">{action.error}</Notice>}
    </div>
  </Panel>
}

function BindingDetail({ binding, edit, configure }: { binding: Binding; edit: (patch: Patch) => void; configure: () => void }) {
  const { state } = useBoard()
  const [editing, setEditing] = useState(false)
  const model = state.models.find(m => m.id === binding.model)
  return <details><summary>Binding · {binding.id} · v{binding.revision}</summary>
    <div className="wb-stack">
      <Facts rows={[
        ['Pipeline', binding.pipeline], ['Dataset', binding.dataset], ['Run overrides', binding.allowOverrides.join(', ') || 'None'],
      ]} />
      <PolicyFacts policy={binding.policy} />
      <div className="wb-actions">
        <a className="btn secondary small" href={href('resources', { model: binding.model, environment: binding.environment })}>Effective resources</a>
        {allowed(state, 'administrator', binding) && <>
          <Button small onClick={configure}>Edit binding</Button>
          <Button small onClick={() => setEditing(true)}>Edit champion rule</Button>
          <Button small onClick={() => edit({ bindings: [binding] })}>Edit binding JSON</Button>
        </>}
        {editing && model && <PolicyEditor binding={binding} task={model.task} legacy={state.pipelines.find(p=>p.id===binding.pipeline)?.adapter==='legacy-v1'}
          close={() => setEditing(false)} review={next => { setEditing(false); edit({ bindings: [next] }) }} />}
      </div>
      <Export type="configuration" id={binding.id} scope={binding} value={{ bindings: [binding] }} title="Binding JSON" />
    </div>
  </details>
}

export function Resources() {
  const { state, route, scope, model } = useBoard()
  const admin = allowed(state, 'administrator')
  const [config, setConfig] = useState<Patch | undefined>(admin && route.filter === 'import' ? {} : undefined)
  const [add, setAdd] = useState(admin && route.filter === 'new-model')
  const [newModel, setNewModel] = useState('')
  const [editingScope, setEditingScope] = useState<Scope>()
  const canBind = writableDestinations(state,scope).length > 0
  const [saved, setSaved] = useState(false)
  const close = () => { setConfig(undefined); setAdd(false); setNewModel(''); setEditingScope(undefined) }
  const bindings = state.bindings.filter(b => inScope(b, scope))
  const datasets = state.datasets.filter(d => inScope(d, scope))
  const profiles = state.profiles.filter(p => !scope.environment || p.id === scope.environment)
  return <>
    <PageTitle title="Resources & settings" subtitle="New revisions affect future requests. Run details retain the original configuration.">
      {route.filter !== 'catalog' && <a className="btn secondary" href={href('resources', { ...scope, filter: 'catalog' })}>
        <History size={16} />Catalog history</a>}
      {admin && <>
        <Button icon={Upload} onClick={() => setConfig({})}>Import configuration</Button>
        <Button variant="primary" icon={Plus} onClick={() => setAdd(true)}>Register model</Button>
      </>}
    </PageTitle>
    {saved && <Notice tone="good">Configuration saved. Review the current settings below.</Notice>}
    {route.filter === 'catalog' && <CatalogHistory />}
    <ResourcesPanel />
    <Panel title="Model bindings and policies" icon={ShieldCheck} aside={canBind &&
      <Button small icon={Settings2} onClick={()=>setEditingScope(scope)}>Configure binding</Button>}>
      <div className="wb-pad wb-stack">
        {bindings.map(b => <BindingDetail key={b.id} binding={b} edit={setConfig} configure={()=>setEditingScope({model:b.model,environment:b.environment})} />)}
        {!bindings.length && <p>No bindings in this scope. Register the approved dataset in Data, then connect a compatible pipeline to this destination.</p>}
      </div>
    </Panel>
    {model && <Panel title="Model definition" icon={Layers} aside={allowed(state, 'administrator', { model: model.id }) &&
      <Button small onClick={() => setConfig({ models: [model] })}>Edit model</Button>}>
      <div className="wb-pad wb-stack">
        <Facts rows={[
          ['Model', model.name + ' · v' + model.revision], ['ID', <Value label="model ID" value={model.id} />],
          ['Owner', model.owner], ['Task', tasks[model.task]], ['Target', model.target],
          ['Horizon', model.horizon == null ? 'Not specified' : model.horizon + ' days'],
          ['Purpose', model.purpose], ['Population', model.population],
        ]} />
        <Export type="configuration" id={model.id} scope={scope} value={{ models: [model] }} title="Model JSON" />
      </div>
    </Panel>}
    <Panel title="Environment profiles" icon={Settings2}>
      <div className="wb-pad wb-stack">
        {profiles.map(p => <details key={p.id}>
          <summary>{p.name} · v{p.revision} · {p.settings.project || 'Project from binding'}</summary>
          <div className="wb-stack">
            <Facts rows={[
              ['Environment', <Value label="environment" value={p.id} />],
              ['Next destinations', p.destinations.map(id => labelFor(state, id)).join(', ') || 'None'],
              ['Visible bindings', state.bindings.filter(b => b.profile === p.id).map(b => b.model).join(', ') || 'None'],
            ]} />
            {allowed(state, 'administrator', { environment: p.id }) && <div><Button small onClick={() => setConfig({ profiles: [p] })}>Edit shared profile</Button></div>}
            <Export type="configuration" id={p.id} scope={{ environment: p.id }} value={{ profiles: [p] }} title="Profile JSON" />
          </div>
        </details>)}
        {!profiles.length && <p>Import a profile with an environment name, resources and permitted destinations.</p>}
      </div>
    </Panel>
    <Panel title="Approved datasets" icon={Database} aside={<a href={href('data', scope)}>Open Data</a>}>
      <div className="wb-pad wb-stack">
        <p className="wb-caption">The publishing team owns sensitivity declarations and label construction. The workbench checks the registered contract and evidence.</p>
        {datasets.map(d => <details key={d.id}>
          <summary>{d.id} · v{d.revision} · {d.rows.toLocaleString()} rows</summary>
          <div className="wb-stack">
            <Facts rows={[
              ['Owner', d.owner], ['Sensitivity', d.sensitivity], ['Contract', d.contractVersion],
              ['Data project', d.dataProject], ['Target', d.target], ['Split', d.split],
              ['Input manifest', <Value label="input manifest" value={d.inputManifest} />],
              ['Dataset fingerprint', <Value label="dataset digest" value={d.fingerprint} />],
            ]} />
            {allowed(state, 'administrator', d) && <div><Button small onClick={() => setConfig({ datasets: [d] })}>Edit registration</Button></div>}
            <Export type="configuration" id={d.id} scope={d} value={{ datasets: [d] }} title="Dataset JSON" />
          </div>
        </details>)}
      </div>
    </Panel>
    {route.filter !== 'catalog' && <CatalogHistory />}
    {admin && <Panel title="Portable configuration" icon={FileJson}>
      <div className="wb-pad wb-stack">
        <p>Export all visible profiles, models, pipelines, bindings and approved publications. Historical decisions stay in the catalog.</p>
        <Export type="configuration" id="workspace" value={configOnly(state)} />
      </div>
    </Panel>}
    {add && <ModelForm close={close} edit={(patch, id) => { setAdd(false); setNewModel(id); setConfig(patch) }} />}
    {editingScope && <BindingEditor scope={editingScope} close={close} onSave={() => setSaved(true)} />}
    {config && <ConfigEditor initial={config} close={close} onSave={() => {
      setSaved(true)
      if (newModel) go('overview', { model: newModel })
    }} />}
  </>
}
