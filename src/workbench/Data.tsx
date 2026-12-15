import { useEffect, useState } from 'react'
import { ArrowLeft, Database, Files, Fingerprint, ListChecks, Play, Upload } from 'lucide-react'
import { Button, Empty, Field, PageTitle, SearchBox } from '../components/ui'
import type { Dataset, Json, Run } from '../corporate'
import { request } from './api'
import { ConfigEditor } from './ConfigEditor'
import { useBoard } from './context'
import { allowed, inScope, labelFor, runLink, tasks } from './lifecycle'
import { href } from './navigation'
import { Badge, date, Dialog, Facts, Notice, Panel, readable, short, Value } from './primitives'
import { Export } from './ResourcesPanel'
import { MonthlyFeeds } from './MonthlyFeeds'

type Catalog = {
  at: string
  schema: Record<string, string>
  coverage: string[] | null
  definition: string
  population: string
  rowKey: string
  groupKey: string | null
  table: string
  tableSha256: string
  assignment: string
  assignmentSha256: string
  shards: { uri: string; sha256: string }[]
}

function SourceManifest({ dataset: d }: { dataset: Dataset }) {
  const [catalog, setCatalog] = useState<Catalog>()
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const { id, model, environment, revision } = d
    setError('')
    request<Catalog>(
      'source',
      { id, model, environment, revision },
      AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]),
    )
      .then((data) => {
        if (!controller.signal.aborted) setCatalog(data)
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message)
      })
    return () => controller.abort()
  }, [d.id, d.environment, d.model, d.revision, attempt])
  if (error)
    return (
      <Notice tone="bad">
        {error}{' '}
        <Button small onClick={() => retry(attempt + 1)}>
          Retry inspection
        </Button>
      </Notice>
    )
  if (!catalog)
    return (
      <Panel>
        <p role="status" className="wb-pad">
          Checking the publication and ordered file manifest…
        </p>
      </Panel>
    )
  const c = catalog
  return (
    <>
      <Panel title="Source contract" icon={ListChecks} aside={<Badge tone="good">Manifests verified</Badge>}>
        <div className="wb-pad wb-stack">
          <Facts
            rows={[
              ['Population', c.population],
              ['Target definition', c.definition],
              ['Coverage', c.coverage?.map((t) => t.slice(0, 10)).join(' to ')],
              ['Observation key', c.rowKey],
              ['Group key', c.groupKey],
              ['Split assignment', <Value label="assignment URI" value={c.assignment} />],
              ['Assignment SHA-256', <Value label="assignment hash" value={c.assignmentSha256} />],
            ]}
          />
          <p className="wb-caption">
            Manifest hashes checked {date(c.at)}. Training preflight checks the data files and assigned rows.
          </p>
          <Export
            type="source-manifest"
            scope={d}
            id={d.id}
            title="Verified publication JSON"
            value={{ revision: d.revision, dataset: d, manifest: c }}
          />
        </div>
      </Panel>
      <Panel title="Ordered source files" icon={Files} aside={<Badge>{c.shards.length} files</Badge>}>
        <div className="wb-pad">
          <Facts
            rows={[
              ['Table manifest', <Value label="table manifest" value={c.table} />],
              ['SHA-256', <Value label="table hash" value={c.tableSha256} />],
            ]}
          />
        </div>
        <div className="wb-table">
          <table className="wb-shards">
            <thead>
              <tr>
                <th>Order</th>
                <th>Object and generation</th>
                <th>SHA-256</th>
              </tr>
            </thead>
            <tbody>
              {c.shards.map((s, i) => (
                <tr key={i}>
                  <td data-column="Order">{i + 1}</td>
                  <td data-column="Object and generation">
                    <Value label="source object" value={s.uri} />
                  </td>
                  <td data-column="SHA-256">
                    <Value label="file hash" value={s.sha256} display={short(s.sha256)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <Dictionary dataset={d} catalog={c} />
    </>
  )
}

function Dictionary({ dataset: d, catalog: c }: { dataset: Dataset; catalog: Catalog }) {
  const [term, setTerm] = useState('')
  const [role, setRole] = useState('')
  const features = new Set(d.features)
  const rows = Object.entries(c.schema).map(([name, type]) => {
    const role =
      name === d.target
        ? 'Target'
        : name === c.rowKey
          ? 'Observation key'
          : name === c.groupKey
            ? 'Group key'
            : features.has(name)
              ? 'Approved feature'
              : 'Outside feature list'
    return { name, type, role }
  })
  const visible = rows.filter(
    (row) =>
      (!role || row.role === role) &&
      [row.name, row.type, row.role].some((value) =>
        value.toLocaleLowerCase().includes(term.trim().toLocaleLowerCase()),
      ),
  )
  return (
    <Panel
      title="Column dictionary"
      aside={
        <Badge>
          {visible.length} of {rows.length} columns
        </Badge>
      }
    >
      <div className="wb-pad wb-actions">
        <SearchBox placeholder="Search columns or data types" value={term} set={setTerm} />
        <select aria-label="Column role" value={role} onChange={(event) => setRole(event.target.value)}>
          <option value="">All roles</option>
          {[...new Set(rows.map((row) => row.role))].map((item) => (
            <option key={item}>{item}</option>
          ))}
        </select>
        {(term || role) && (
          <Button
            small
            onClick={() => {
              setTerm('')
              setRole('')
            }}
          >
            Clear filters
          </Button>
        )}
      </div>
      {!visible.length ? (
        <p className="wb-pad wb-muted" role="status">
          No columns match these filters.
        </p>
      ) : (
        <div className="wb-table">
          <table className="wb-dictionary">
            <thead>
              <tr>
                <th>Column</th>
                <th>Data type</th>
                <th>Role in this model</th>
              </tr>
            </thead>
            <tbody>
              {visible.map(({ name, type, role }) => (
                <tr key={name}>
                  <td>
                    <Value label="column" value={name} />
                  </td>
                  <td data-column="Data type">{type}</td>
                  <td data-column="Role">
                    {role === 'Target' ? (
                      <Badge tone="info">Target</Badge>
                    ) : role === 'Approved feature' ? (
                      <Badge tone="good">Approved feature</Badge>
                    ) : (
                      role
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  )
}

function Publication({ dataset: d, source }: { dataset: Dataset; source: boolean }) {
  const { state } = useBoard()
  const [edit, setEdit] = useState(false)
  const binding = state.bindings.find((b) => inScope(b, d))
  const pipeline = state.pipelines.find((p) => p.id === binding?.pipeline)
  const model = state.models.find((m) => m.id === d.model)
  const runs = state.runs.filter(
    (r) => inScope(r, d) && r.resolved.dataset.id === d.id && r.resolved.dataset.revision === d.revision,
  )
  const scope = { model: d.model, environment: d.environment }
  return (
    <>
      <Panel
        title={d.id + ' · v' + d.revision}
        icon={source ? Files : Database}
        aside={
          <div className="wb-actions">
            {binding?.dataset === d.id && <Badge tone="good">Default input</Badge>}
            <Badge>{labelFor(state, d.environment)}</Badge>
          </div>
        }
      >
        <div className="wb-pad wb-stack">
          <div className="wb-columns">
            <Facts
              rows={[
                ['Model', <a href={href('overview', scope)}>{model?.name ?? d.model}</a>],
                ['Task', tasks[d.task]],
                ['Target', <Value label="target" value={d.target} />],
                ['Ordered rows', d.rows.toLocaleString()],
                ['Split strategy', readable(d.split)],
              ]}
            />
            <Facts
              rows={[
                ['Publisher', d.owner],
                ['Sensitivity', d.sensitivity],
                ['GCP project', <Value label="data project" value={d.dataProject} />],
                ['Contract', d.contractVersion],
                ['Runs using revision', runs.length],
              ]}
            />
          </div>
          <Facts
            rows={[
              [
                'Approved features',
                <div className="wb-actions">
                  {d.features.map((f) => (
                    <Badge key={f}>{f}</Badge>
                  ))}
                </div>,
              ],
              ['Input manifest', <Value label="input manifest" value={d.inputManifest} />],
              ['Manifest SHA-256', <Value label="manifest hash" value={d.manifestSha256} />],
              ['Data fingerprint', <Value label="dataset fingerprint" value={d.fingerprint} />],
            ]}
          />
          {d.sourceBigQuery && (
            <Facts
              rows={[
                [
                  'Source BigQuery',
                  <Value
                    label="source BigQuery dataset"
                    value={d.sourceBigQuery.project + '.' + d.sourceBigQuery.dataset}
                  />,
                ],
                ['Location', d.sourceBigQuery.location],
              ]}
            />
          )}
          <div className="wb-actions">
            {binding && allowed(state, 'contributor', d) && (
              <a className="btn primary small" href={href('train', { ...scope, dataset: d.id })}>
                <Play size={14} />
                Train with this dataset
              </a>
            )}
            <a
              className="btn secondary small"
              href={href(source ? 'data' : 'source', { ...scope, id: d.id })}
            >
              {source ? 'View dataset' : 'Inspect source'}
            </a>
            {allowed(state, 'administrator', d) && (
              <Button small onClick={() => setEdit(true)}>
                Edit registration
              </Button>
            )}
          </div>
          <Export type="configuration" id={d.id} scope={d} value={{ datasets: [d] }} title="Dataset JSON" />
        </div>
      </Panel>
      {source &&
        (pipeline?.adapter === 'healthpipe-v1' && d.contractVersion === 'lifecycle-publication/v1' ? (
          <SourceManifest key={d.id + ':' + d.revision} dataset={d} />
        ) : (
          <Notice>
            {!binding
              ? 'A model binding is required for source inspection.'
              : 'This producer records file details in run evidence.'}{' '}
            <a href={href(binding ? 'runs' : 'resources', scope)}>
              {binding ? 'View runs' : 'Configure binding'}
            </a>
          </Notice>
        ))}
      {!source && !!runs.length && (
        <Panel title="Runs using this revision">
          <div className="wb-pad wb-stack">
            {runs.map((r) => (
              <div className="wb-between" key={r.id}>
                <a href={href('run', runLink(r))}>
                  {date(r.createdAt)} · {short(r.id)}
                </a>
                <Badge>{readable(r.execution)}</Badge>
              </div>
            ))}
          </div>
        </Panel>
      )}
      {edit && <ConfigEditor initial={{ datasets: [d] }} close={() => setEdit(false)} />}
    </>
  )
}

export function SplitRoles({ split }: { split: Json }) {
  const roles: Json[] = Array.isArray(split.roles) ? split.roles : []
  if (!roles.length) return <p>Role counts were not reported for this assignment.</p>
  return (
    <div className="wb-table">
      <table className="wb-split">
        <thead>
          <tr>
            <th>Role</th>
            <th>Purpose</th>
            <th>Rows</th>
            <th>Patients</th>
          </tr>
        </thead>
        <tbody>
          {roles.map((role) => (
            <tr key={String(role.name)}>
              <th scope="row">{String(role.name)}</th>
              <td data-column="Purpose">
                {String(role.meaning ?? 'See contract')} {role.used === false && <Badge>Unused</Badge>}
              </td>
              <td data-column="Rows">{String(role.rows ?? '—')}</td>
              <td data-column="Patients">{String(role.patients ?? '—')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function FrozenData({ runs, evaluation }: { runs: Run[]; evaluation: boolean }) {
  const { scope } = useBoard()
  const groups = new Map<string, Run[]>()
  for (const run of runs) {
    const { dataset, split, basis } = run.resolved
    const id = evaluation ? basis.id : split.id
    if (!id) continue
    const key = JSON.stringify([
      run.model,
      run.environment,
      dataset.id,
      dataset.revision,
      dataset.manifestSha256,
      id,
      evaluation ? null : split.roles,
    ])
    groups.set(key, [...(groups.get(key) ?? []), run])
  }
  if (!groups.size)
    return (
      <Panel>
        <Empty
          icon={Fingerprint}
          title={evaluation ? 'No evaluation versions yet' : 'No saved splits yet'}
          message={
            evaluation
              ? 'The evaluation cohort is frozen when a training request is recorded.'
              : 'The publisher supplies the assignment. Review training to check role counts before starting a run.'
          }
        >
          <a className="btn secondary" href={href('data', scope)}>
            View datasets
          </a>
        </Empty>
      </Panel>
    )
  return (
    <>
      {Array.from(groups, ([key, group]) => {
        const run = group[0],
          { dataset: d, split, basis } = run.resolved
        return (
          <Panel
            key={key}
            title={d.id + ' · v' + d.revision}
            aside={
              <Badge>
                {group.length} {group.length === 1 ? 'run' : 'runs'}
              </Badge>
            }
          >
            <div className="wb-pad wb-stack">
              {evaluation ? (
                <Facts
                  rows={[
                    ['Evaluation ID', <Value label="evaluation ID" value={String(basis.id)} />],
                    ['Target', d.target],
                    ['Observation key', String(basis.observationKey ?? 'Unreported')],
                    ['Holdout rows', String(basis.rows ?? 'Unreported')],
                    ['Patients', String(basis.patients ?? 'Unreported')],
                    ['Test window', Array.isArray(basis.window) ? basis.window.join(' to ') : undefined],
                  ]}
                />
              ) : (
                <>
                  <Facts
                    rows={[
                      ['Strategy', readable(d.split)],
                      ['Assignment ID', <Value label="assignment ID" value={String(split.id)} />],
                      ['Fingerprint', <Value label="snapshot fingerprint" value={d.fingerprint} />],
                    ]}
                  />
                  <SplitRoles split={split} />
                </>
              )}
              <div className="wb-actions">
                {group.map((r) => (
                  <a key={r.id} href={href('run', runLink(r))}>
                    Run · {short(r.id)}
                  </a>
                ))}
              </div>
              <Export
                type="evaluation"
                id={run.id}
                scope={run}
                title="Frozen dataset, split and evaluation JSON"
                value={{ dataset: d, split, basis }}
              />
            </div>
          </Panel>
        )
      })}
    </>
  )
}

function RegisterDataset({ close }: { close: () => void }) {
  const { state, scope } = useBoard()
  const [draft, setDraft] = useState<Dataset[]>()
  const [modelId, setModel] = useState(scope.model ?? '')
  const [environment, setEnvironment] = useState(scope.environment ?? '')
  const [id, setId] = useState('')
  const model = state.models.find((m) => m.id === modelId)
  const duplicate = state.datasets.some((d) => d.id === id)
  const canEdit = allowed(state, 'administrator', { model: modelId, environment })
  if (draft) return <ConfigEditor initial={{ datasets: draft }} close={close} />
  return (
    <Dialog title="Register dataset" close={close} wide>
      <p>
        Use the publishing team’s approved metadata. Registration adds a reference without copying source
        records or changing the default dataset.
      </p>
      <form
        className="wb-stack"
        onSubmit={(e) => {
          e.preventDefault()
          if (!model || duplicate || !canEdit) return
          const form = new FormData(e.currentTarget)
          const field = (name: string) => String(form.get(name) ?? '').trim()
          setDraft([
            {
              id,
              revision: 0,
              model: model.id,
              task: model.task,
              target: model.target,
              environment,
              dataProject: field('project'),
              inputManifest: field('manifest'),
              manifestSha256: field('sha'),
              fingerprint: field('fingerprint'),
              owner: field('owner'),
              rows: Number(field('rows')),
              features: field('features')
                .split(',')
                .map((f) => f.trim()),
              contractVersion: field('contract'),
              sensitivity: field('sensitivity'),
              split: field('split'),
            },
          ])
        }}
      >
        <div className="wb-columns">
          <Field label="Model" help={model ? 'Target · ' + model.target : undefined}>
            <select required value={modelId} onChange={(e) => setModel(e.target.value)}>
              <option value="">Choose model</option>
              {state.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Environment">
            <select required value={environment} onChange={(e) => setEnvironment(e.target.value)}>
              <option value="">Choose environment</option>
              {state.profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          <Field
            label="Dataset ID"
            help={
              duplicate
                ? 'This ID already exists. Edit its registration to publish a revision.'
                : 'Use lowercase letters, digits and hyphens.'
            }
          >
            <input
              required
              value={id}
              onChange={(e) => setId(e.target.value)}
              pattern="[a-z][a-z0-9\-]{0,127}"
            />
          </Field>
          <Field label="GCP data project">
            <input name="project" required />
          </Field>
          <Field label="Publisher">
            <input name="owner" required />
          </Field>
          <Field label="Declared sensitivity">
            <input name="sensitivity" required />
          </Field>
          <Field label="Data contract">
            <input name="contract" required placeholder="lifecycle-publication/v1" />
          </Field>
          <Field label="Split strategy">
            <input name="split" required placeholder="group" />
          </Field>
          <Field label="Ordered rows">
            <input type="number" min="1" name="rows" required />
          </Field>
          <Field label="Approved features in order" help="Separate column names with commas.">
            <input required name="features" />
          </Field>
        </div>
        <Field label="Approved manifest with generation">
          <input required name="manifest" placeholder="gs://bucket/publication.json#generation" />
        </Field>
        <Field label="Manifest SHA-256">
          <input required name="sha" pattern="[a-f0-9]{64}" />
        </Field>
        <Field label="Dataset fingerprint">
          <input required name="fingerprint" pattern="[a-f0-9]{64}" />
        </Field>
        {model && environment && !canEdit && (
          <Notice tone="warn">
            Registration requires administrator access in this model and environment.
          </Notice>
        )}
        <div className="wb-between">
          <Button type="button" icon={Upload} onClick={() => setDraft([])}>
            Import JSON
          </Button>
          <Button type="submit" variant="primary" disabled={duplicate || !canEdit}>
            Review registration
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

export function DataPage({ source = false }: { source?: boolean }) {
  const { state, scope, route } = useBoard()
  const [search, setSearch] = useState('')
  const [adding, setAdding] = useState(false)
  const publications = state.datasets.filter((d) => inScope(d, scope))
  const rows = publications.filter((d) =>
    [
      d.id,
      d.model,
      state.models.find((m) => m.id === d.model)?.name,
      d.environment,
      d.owner,
      d.target,
      d.inputManifest,
      d.dataProject,
      ...d.features,
    ]
      .join(' ')
      .toLowerCase()
      .includes(search.toLowerCase().trim()),
  )
  const selected = publications.find((d) => d.id === route.id)
  const page = source ? 'source' : 'data'
  const monthly = source && route.filter === 'monthly'
  const hasFeeds = state.monthlyReports?.some(ref=>inScope(ref,scope))
  const filter = route.filter === 'splits' || route.filter === 'evaluation' ? route.filter : undefined
  return (
    <>
      <PageTitle
        title={source ? 'Source Data' : 'Data'}
        subtitle={
          monthly ? 'Review volume, encounter types, input drift and quality by delivery month.' : source
            ? 'Browse publisher manifests, ordered files and column definitions for approved inputs.'
            : 'Choose a dataset for training or inspect the split and evaluation records saved with each run.'
        }
      >
        {route.id && !monthly ? (
          <a className="btn secondary" href={href(page, scope)}>
            <ArrowLeft size={15} />
            Back to {source ? 'sources' : 'datasets'}
          </a>
        ) : (
          !source &&
          !filter &&
          allowed(state, 'administrator', scope) && (
            <Button icon={Upload} onClick={() => setAdding(true)}>
              Register dataset
            </Button>
          )
        )}
      </PageTitle>
      {source && (hasFeeds || monthly) && (
        <nav className="wb-sections" aria-label="Source Data sections">
          <a aria-current={!monthly ? 'page' : undefined} href={href('source',scope)}>Published snapshots</a>
          <a aria-current={monthly ? 'page' : undefined} href={href('source',{...scope,filter:'monthly'})}>Monthly feeds</a>
        </nav>
      )}
      {!source && (
        <nav className="wb-sections" aria-label="Data sections">
          {[
            [undefined, 'Datasets'],
            ['splits', 'Saved splits'],
            ['evaluation', 'Evaluation versions'],
          ].map(([id, label]) => (
            <a
              key={label}
              aria-current={filter === id ? 'page' : undefined}
              href={href('data', { ...scope, filter: id })}
            >
              {label}
            </a>
          ))}
        </nav>
      )}
      {monthly ? <MonthlyFeeds /> : filter && !source ? (
        <FrozenData runs={state.runs.filter((r) => inScope(r, scope))} evaluation={filter === 'evaluation'} />
      ) : route.id ? (
        selected ? (
          <Publication key={selected.id + ':' + selected.revision} dataset={selected} source={source} />
        ) : (
          <Notice tone="warn">This publication is unavailable in the selected model and environment.</Notice>
        )
      ) : (
        <Panel
          title={
            <>
              {source ? 'Published snapshots' : 'Approved datasets'}{' '}
              <span className="wb-count">{rows.length}</span>
            </>
          }
          aside={
            <SearchBox
              value={search}
              set={setSearch}
              placeholder={source ? 'Search publishers or files' : 'Search datasets or features'}
            />
          }
        >
          {rows.length ? (
            <div className="wb-table">
              <table className="wb-data-table">
                <thead>
                  <tr>
                    <th>{source ? 'Publication' : 'Dataset'} &amp; model</th>
                    <th>Environment</th>
                    <th>{source ? 'Publisher' : 'Target'}</th>
                    <th>Rows</th>
                    <th>{source ? 'GCP project' : 'Split'}</th>
                    <th>
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((d) => {
                    const model = state.models.find((m) => m.id === d.model)
                    const link = href(page, { ...scope, id: d.id })
                    return (
                      <tr key={d.id}>
                        <td>
                          <a href={link}>
                            {d.id} · v{d.revision}
                          </a>
                          <small>{model?.name ?? d.model}</small>
                        </td>
                        <td data-column="Environment">
                          <Badge>{labelFor(state, d.environment)}</Badge>
                        </td>
                        <td data-column={source ? 'Publisher' : 'Target'}>
                          {source ? d.owner : d.target}
                          <small>{source ? d.sensitivity : tasks[d.task]}</small>
                        </td>
                        <td data-column="Rows">{d.rows.toLocaleString()}</td>
                        <td data-column={source ? 'GCP project' : 'Split'}>
                          {source ? d.dataProject : readable(d.split)}
                        </td>
                        <td data-column="Action">
                          <a href={link}>{source ? 'Inspect source' : 'View dataset'}</a>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty
              icon={Database}
              title={search ? 'No matching records' : 'No publications in this scope'}
              message={
                search
                  ? 'Search by model, target, feature or publisher.'
                  : 'Register the approved publication for this model and environment.'
              }
            >
              {search ? (
                <Button onClick={() => setSearch('')}>Clear search</Button>
              ) : (
                <a className="btn secondary" href={href('resources', scope)}>
                  Open settings
                </a>
              )}
            </Empty>
          )}
        </Panel>
      )}
      {source && !route.id && !monthly && (
        <Notice>
          Each snapshot belongs to its destination environment. The publisher supplies the sensitivity and
          coverage. {hasFeeds ? 'Open Monthly feeds for a separate synthetic encounter report.' :
            'No monthly report is registered for this selection.'}
        </Notice>
      )}
      {adding && <RegisterDataset close={() => setAdding(false)} />}
    </>
  )
}
