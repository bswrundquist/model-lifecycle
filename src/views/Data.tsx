import { activeBinding, matchesBinding } from '../domain/bindings'
import { catalogUrl } from '../domain/sourceData'
import { bundledHorizon } from '../domain/families'
import { datasetKey, definitionContract, definitionVersion, snapshotLabel } from '../domain/datasetCatalog'
import { resolveBatch, type BatchInput } from '../domain/batch'
import { resourcesFor } from '../domain/cloud'
import { releaseModels } from '../domain/releases'
import { useState } from 'react'
import { loadBundledReceipt } from '../domain/published'
import { CreatePublishedDataset, PublishedHoldout, PublishedMembership, PublishedRegistration } from './PublishedData'
import { registerReceipt, strategyName } from '../domain/published'
import {
  CalendarRange,
  CheckCircle2,
  Database as DatabaseIcon,
  Download,
  FileCheck2,
  GitBranch,
  Layers3,
  Plus,
  ScanLine,
  Users,
} from 'lucide-react'
import { useWorkspace, type DataTab } from '../components/workspace'
import { RecordLink } from '../components/RecordLink'
import { addEvaluation, defaultSplit, discoverDataset, saveSplit, splitPreview } from '../domain/data'
import { transaction } from '../domain/store'
import { activePolicy, byId, partitions, type Dataset, type SplitConfig } from '../domain/types'
import {
  ArtifactPath,
  Button,
  dsName,
  downloadJson,
  ErrorBox,
  evName,
  Field,
  fmtDate,
  fmtTime,
  KeyValues,
  Note,
  PageTitle,
  splitName,
  Tabs,
  TextLink,
  useAction,
} from '../components/ui'
import { setPolicy } from '../domain/engine'

const dataDescriptions: Record<DataTab, string> = {
  Datasets: 'Frozen model-ready snapshots derived from the source feeds. Open a dataset to inspect its dates, schema, and GCS manifest.',
  'Saved splits': 'A split divides a snapshot into training, validation, and held-out evaluation groups. Choosing a published holdout automatically activates its evaluation version.',
  'Evaluation versions': 'Locks a saved split together with its scoring method so every champion and challenger is measured on the exact same held-out basis.',
}

export function DataPage({ syncError, tab, setTab }: {
  syncError?: string
  tab: DataTab
  setTab: (value: DataTab) => void
}) {
  const { db, p, show } = useWorkspace(),
    published = useAction()
  const datasets = db.datasets.filter((d) => d.projectId === p.id).toReversed(),
    assignments = db.assignments.filter((a) => a.projectId === p.id).toReversed(),
    evaluations = db.evaluations.filter((e) => e.projectId === p.id).toReversed()
  const groups = new Map<string, Dataset[]>()
  for (const d of datasets) {
    const key = datasetKey(d, datasets)
    const group = groups.get(key) ?? []
    group.push(d)
    groups.set(key, group)
  }
  const latestSnapshots = Array.from(
    groups.values(),
    (group) => group.sort((a, b) => b.end.localeCompare(a.end) || b.createdAt - a.createdAt)[0],
  )
  const bundledInput = activeBinding('dev').horizons[p.id]
  const canCreate = db.mode === 'live' && bundledHorizon(p.id) && bundledInput && matchesBinding(resourcesFor(p, 'dev'), activeBinding('dev'))
  const registeredBundle =
    bundledInput && datasets.find((d) => d.id === 'gcs-dataset-' + bundledInput.dataset.sha256)
  const count =
    tab === 'Datasets' ? groups.size : tab === 'Saved splits' ? assignments.length : evaluations.length
  const action =
    tab === 'Evaluation versions' && assignments.length
      ? 'evaluation'
      : tab !== 'Datasets' && datasets.length > 0
        ? 'split'
        : 'register'
  const actionLabel = {
    register: 'Register Dataset',
    split: 'Choose or define split',
    evaluation: 'Create Evaluation Version',
  }[action]
  const emptyMessage =
    tab === 'Datasets'
      ? 'Register a dataset to see its snapshots here.'
      : !datasets.length
        ? 'Register a dataset to set up the holdout for this model.'
        : action === 'split'
          ? 'Create a split from a registered dataset to define its holdout.'
          : action === 'evaluation'
            ? 'Create an evaluation version from a saved split.'
            : 'Register a receipt with split assignments once labeled data is available.'
  return (
    <>
      <PageTitle
        title="Data"
        subtitle="Choose the observations this project learns from and the examples you will set aside to test its models."
      >
        {tab === 'Datasets' &&
          (registeredBundle || (db.mode === 'demo' && datasets.length > 0 && bundledHorizon(p.id))) && (
            <Button
              icon={DatabaseIcon}
              disabled={published.busy}
              onClick={() => {
                if (registeredBundle) return show({ type: 'dataset', id: registeredBundle.id })
                void published.run(async () => {
                  const receipt = await loadBundledReceipt(p.id)
                  const dataset = await transaction((d) =>
                    registerReceipt(d, byId(d.projects, p.id), receipt),
                  )
                  show({ type: 'dataset', id: dataset.id })
                })
              }}
            >
              {published.busy
                ? 'Reading snapshot…'
                : p.horizon === 30
                  ? 'Open six-month GCS dataset'
                  : `Open ${p.horizon}-day GCS dataset`}
            </Button>
          )}
        <Button variant="primary" icon={Plus} onClick={() => show({ type: action })}>
          {actionLabel}
        </Button>
      </PageTitle>
      <ErrorBox text={published.error || syncError || ''} />
      <ol className="data-workflow" aria-label="Data preparation steps">
        <li><div><h2>Review source data</h2><p>Browse the monthly feeds shared by all projects.</p>
          <a className="inline-link" href={catalogUrl(p.id)}>Browse source data</a></div></li>
        <li><div><h2>Create or use a dataset</h2><p>A snapshot fixes the inputs and outcomes for a particular date range.</p>
          <div className="actions wrap">
          <TextLink onClick={() => {
            if (!datasets.length) return show({ type: 'register' })
            setTab('Datasets')
            requestAnimationFrame(() => document.getElementById('data-library')?.focus())
          }}>
            {datasets.length ? 'View datasets' : db.mode === 'live' ? 'Use published dataset' : 'Add a dataset'}
          </TextLink>
          {canCreate && <TextLink onClick={() => show({ type: 'register', create: true })}>Create GCS snapshot</TextLink>}
          </div></div></li>
        <li><div><h2>Define the holdout</h2><p>Set aside examples before training so you can test how well a finished model predicts their outcomes.</p>
          {datasets.length ? <TextLink onClick={() => show({ type: 'split' })}>Review split options</TextLink>
            : <small>Choose a dataset first</small>}</div></li>
      </ol>
      <Tabs items={['Datasets', 'Saved splits', 'Evaluation versions']} value={tab} onChange={setTab} />
      <section id="data-library" tabIndex={-1} className="card table-card">
        <div className="card-heading">
          <div>
            <h2>
              {tab === 'Datasets' ? <DatabaseIcon size={18} /> : <Layers3 size={18} />} {tab}
              <span className="count-chip">{count}</span>
            </h2>
            <p>{dataDescriptions[tab]}</p>
          </div>
        </div>
        {count === 0 ? (
          <p className="empty-data-message">{emptyMessage}</p>
        ) : (
          <div className="table-scroll">
            <table>
              {tab === 'Datasets' ? (
                <>
                  <thead>
                    <tr>
                      <th>Dataset / latest snapshot</th>
                      <th>Rows</th>
                      <th>Patients</th>
                      <th>Parquet files</th>
                      <th>Created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {latestSnapshots.map((d) => (
                      <tr key={d.id}>
                        <td>
                          <button
                            className="table-title"
                            onClick={() => show({ type: 'dataset', id: d.id })}
                          >
                            {d.name}
                          </button>
                          <small>
                            {'Definition v' + definitionVersion(d, datasets)} ·{' '}
                            {groups.get(datasetKey(d, datasets))!.length === 1
                              ? '1 snapshot'
                              : groups.get(datasetKey(d, datasets))!.length + ' snapshots'}{' '}
                            · {d.start} – {d.end} ·{' '}
                            {d.published ? d.uri.slice(5).split('/')[0] : 'Simulated snapshot'}
                          </small>
                        </td>
                        <td>{d.rows.toLocaleString()}</td>
                        <td>{d.patients.toLocaleString()}</td>
                        <td>{d.files.length}</td>
                        <td>{fmtDate(d.createdAt, true)}</td>
                      </tr>
                    ))}
                  </tbody>
                </>
              ) : tab === 'Saved splits' ? (
                <>
                  <thead>
                    <tr>
                      <th>Split assignment</th>
                      <th>Strategy</th>
                      <th>Dataset</th>
                      <th>Partitions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {assignments.map((a) => (
                      <tr key={a.id}>
                        <td>
                          <RecordLink className="table-title" record={{ type: 'assignment', id: a.id }}>
                            {splitName(db, a.id)}
                          </RecordLink>
                        </td>
                        <td>{strategyName(byId(db.definitions, a.definitionId).config)}</td>
                        <td>{dsName(db, a.datasetId)}</td>
                        <td>3</td>
                      </tr>
                    ))}
                  </tbody>
                </>
              ) : (
                <>
                  <thead>
                    <tr>
                      <th>Evaluation version</th>
                      <th>Dataset</th>
                      <th>Split assignment</th>
                      <th>Scoring version</th>
                      <th>Policy use</th>
                    </tr>
                  </thead>
                  <tbody>
                    {evaluations.map((e) => (
                      <tr key={e.id}>
                        <td>
                          <button
                            className="table-title"
                            onClick={() => show({ type: 'evaluationInfo', id: e.id })}
                          >
                            {evName(db, e.id)}
                          </button>
                        </td>
                        <td>{dsName(db, e.datasetId)}</td>
                        <td>{splitName(db, e.assignmentId)}</td>
                        <td>
                          <code>{e.scoringId}</code>
                        </td>
                        <td>
                          {activePolicy(db, p).evaluationId === e.id ? (
                            <span className="pill green">Active</span>
                          ) : (
                            'Available'
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </>
              )}
            </table>
          </div>
        )}
      </section>
    </>
  )
}
function Lineage({ datasetId, assignmentId }: { datasetId?: string; assignmentId?: string }) {
  const { db, p, show } = useWorkspace()
  const used = db.experiments.filter(
    (e) =>
      e.projectId === p.id &&
      (datasetId ? e.context.datasetId === datasetId : e.context.assignmentId === assignmentId),
  )
  const candidates = releaseModels(db, p.id).filter((m) =>
    datasetId ? m.training?.datasetId === datasetId : m.training?.assignmentId === assignmentId,
  )
  return (
    <section>
      <h3>Release lineage</h3>
      <div className="linked-list">
        {candidates.length ? (
          candidates.map((m) => (
            <TextLink key={m.id} onClick={() => show({ type: 'release', id: m.id })}>
              {m.name}
              {m.id === p.championId && ' · Current champion'}
              {m.archived && ' · Archived'}
            </TextLink>
          ))
        ) : (
          <p className="muted">No challenger references this version yet.</p>
        )}
      </div>
      {used.length > 0 && (
        <details>
          <summary>Historical experiments ({used.length})</summary>
          <div className="linked-list">
            {used.map((e) => (
              <TextLink key={e.id} onClick={() => show({ type: 'experiment', id: e.id })}>
                {e.name}
                {e.archived && ' · Archived'}
              </TextLink>
            ))}
          </div>
        </details>
      )}
    </section>
  )
}

function SchemaTable({ d }: { d: Dataset }) {
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Column</th>
            <th>Type</th>
            <th>Role</th>
          </tr>
        </thead>
        <tbody>
          {d.schema.map((c) => (
            <tr key={c.name}>
              <td>
                <code>{c.name}</code>
              </td>
              <td>{c.type}</td>
              <td>{c.name === d.target ? 'target' : c.role}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
export function DatasetDetail({ id }: { id: string }) {
  const { db, show, p } = useWorkspace(),
    d = byId(db.datasets, id)
  const syncAction = useAction()
  const family = db.datasets.filter((s) =>
    s.projectId === d.projectId && datasetKey(s, db.datasets) === datasetKey(d, db.datasets))
  const revisions = [...new Set(family.map((s) => definitionVersion(s, db.datasets)))].sort((a, b) => b - a)
  return (
    <div className="stack">
      <div className="actions">
          <Button
            variant="primary"
            icon={GitBranch}
            onClick={() => show({ type: 'split', datasetId: id })}
          >
            {d.published ? 'Review patient holdout' : 'Create Split'}
          </Button>
        <Button icon={Plus} onClick={() => show({ type: 'register', parentId: id, create: Boolean(d.published?.sourceSnapshot) })}>
          New snapshot
        </Button>
        {d.published && (
          <a
            className="btn secondary"
            href={
              'https://console.cloud.google.com/storage/browser/' +
              d.uri.slice(5).split('/').map(encodeURIComponent).join('/')
            }
            target="_blank"
            rel="noreferrer"
          >
            Open in Cloud Storage
          </a>
        )}
      </div>
      <KeyValues
        rows={[
          ['Dataset', d.name],
          ['Definition', 'v' + definitionVersion(d, db.datasets)],
          ...(d.published && !d.published.sourceSnapshot && d.uri === 'gs://'+activeBinding('dev').dataBucket+'/hospitalization-30d/model_data/' ? [
            ['Delivery automation', p.monthlySnapshotSync === false ? 'Manual registration' : 'On each completed delivery · rolling six-month window'],
          ] as [string, string][] : []),
          ['Snapshot ID', d.id],
          ...(d.published?.sourceSnapshot ? [['Source snapshot', <ArtifactPath value={d.published.sourceSnapshot.uri} />] as [string, React.ReactNode]] : []),
          ['Created', fmtDate(d.createdAt, true) + ' · ' + fmtTime(d.createdAt)],
          [
            'GCS source',
            d.inputList && 'paths' in d.inputList ? (
              d.inputList.paths.length + ' explicit paths'
            ) : (
              <ArtifactPath value={d.uri} />
            ),
          ],
          ['Snapshot manifest', <ArtifactPath value={d.manifest} />],
          ['Manifest generation', d.manifestGeneration],
          ['Rows / unique patients', d.rows.toLocaleString() + ' / ' + d.patients.toLocaleString()],
          ['Date range', d.start + ' to ' + d.end],
          [
            'Target / patient ID / timestamp',
            [d.target, d.patientColumn || 'None', d.timeColumn || 'None'].join(' / '),
          ],
          ['Labels available through', d.availableThrough],
        ]}
      />
      {d.published && !d.published.sourceSnapshot && d.uri === 'gs://'+activeBinding('dev').dataBucket+'/hospitalization-30d/model_data/' && (
        <div>
          <label className="check">
            <input type="checkbox" checked={p.monthlySnapshotSync !== false} disabled={syncAction.busy}
              onChange={(e) => {
                const enabled = e.currentTarget.checked
                void syncAction.run(async () => {
                  await transaction((draft) => { byId(draft.projects, p.id).monthlySnapshotSync = enabled })
                })
              }} />
            Automatically register completed deliveries
          </label>
          <ErrorBox text={syncAction.error} />
        </div>
      )}
      <section>
        <h3>Snapshot history</h3>
        {revisions.map((version) => (
          <div key={version} className="linked-list">
            <h4>Definition v{version}</h4>
            {family.filter((s) => definitionVersion(s, db.datasets) === version)
              .sort((a, b) => b.end.localeCompare(a.end) || b.createdAt - a.createdAt)
              .map((s) => <button key={s.id} disabled={s.id === id} onClick={() => show({ type: 'dataset', id: s.id })}>
                {snapshotLabel(s)}
              </button>)}
          </div>
        ))}
      </section>
      {d.inputList && <BatchDetails selection={d.inputList} />}
      {d.published && (
        <section className="stack">
          <h3>Published GCS snapshot</h3>
          <KeyValues
            rows={[
              ['Prediction target', d.published.targetDefinition],
              ['Model inputs', d.published.features.join(', ')],
              ['Positive labels', d.published.positiveLabels.toLocaleString()],
              ['Pending labels', d.published.unknownLabels],
              ['Parent snapshot', <ArtifactPath value={d.published.parentManifest?.uri} />],
            ]}
          />
          <h3>Saved split assignments</h3>
          {!db.assignments.some((a) => a.datasetId === id) && d.published.assignmentPending && <Note>{d.published.assignmentPending}</Note>}
          <div className="linked-list">
            {db.assignments
              .filter((a) => a.datasetId === id)
              .map((a) => (
                <TextLink key={a.id} onClick={() => show({ type: 'assignment', id: a.id })}>
                  {a.name}
                </TextLink>
              ))}
          </div>
        </section>
      )}
      <section>
        <h3>Parquet schema</h3>
        <SchemaTable d={d} />
      </section>
      <details>
        <summary>Object manifest · {d.files.length} fixed file generations</summary>
        <pre>{JSON.stringify(d.files, null, 2)}</pre>
      </details>
      <Lineage datasetId={id} />
    </div>
  )
}
export function RegisterDataset({ parentId, splitDatasetId, create }: { parentId?: string; splitDatasetId?: string; create?: boolean }) {
  const { db, p } = useWorkspace()
  const publishedParent = parentId && byId(db.datasets, parentId).published
  const publishedDefault =
    splitDatasetId || publishedParent ||
    (!parentId && (db.mode === 'live' || (p.family && !db.datasets.some((d) => d.projectId === p.id))))
  const canCreate = db.mode === 'live' && bundledHorizon(p.id) && activeBinding('dev').horizons[p.id] && matchesBinding(resourcesFor(p, 'dev'), activeBinding('dev'))
  const tabs =
    db.mode === 'live'
      ? canCreate
        ? ['Published GCS manifest', 'Create from source']
        : ['Published GCS manifest']
      : ['Simulated discovery', 'Published GCS manifest']
  const [tab, setTab] = useState(
    create && canCreate
      ? 'Create from source'
      : publishedDefault || db.mode === 'live'
        ? 'Published GCS manifest'
        : 'Simulated discovery',
  )
  return (
    <div className="stack">
      {!parentId && !splitDatasetId && tabs.length > 1 && (
        <Tabs items={tabs} value={tab} onChange={setTab} />
      )}
      {tab === 'Create from source' ? <CreatePublishedDataset previous={parentId ? byId(db.datasets, parentId) : undefined} /> : tab === 'Published GCS manifest' ? (
        <PublishedRegistration splitDatasetId={splitDatasetId} />
      ) : (
        <SimulatedRegistration parentId={parentId} />
      )}
    </div>
  )
}
function BatchDetails({ selection, open = false }: { selection: BatchInput; open?: boolean }) {
  const { paths } = resolveBatch(selection)
  return (
    <details open={open}>
      <summary>Selected batch paths · {paths.length}</summary>
      <pre tabIndex={0}>{paths.join('\n')}</pre>
      <Button
        small
        icon={Download}
        onClick={() => downloadJson(JSON.stringify(selection, null, 2), 'batch-input.json')}
      >
        Download input list
      </Button>
    </details>
  )
}

function SimulatedRegistration({ parentId }: { parentId?: string }) {
  const { db, p, replace, notify } = useWorkspace(),
    parent = parentId ? byId(db.datasets, parentId) : undefined
  const [name, setName] = useState(parent?.name || ''),
    [mode, setMode] = useState<'dates' | 'paths'>(
      parent?.inputList && 'paths' in parent.inputList ? 'paths' : 'dates',
    ),
    [base, setBase] = useState(
      parent?.inputList && 'base_uri' in parent.inputList
        ? parent.inputList.base_uri
        : 'gs://' +
            (resourcesFor(p, 'dev').bucketName || 'demo-model-lifecycle') +
            '/' +
            p.id +
            '/incoming',
    ),
    [dates, setDates] = useState(parent ? '' : '2026-10-01\n2026-10-08\n2026-10-20'),
    [paths, setPaths] = useState(''),
    [snapshot, setSnapshot] = useState<Dataset>()
  const a = useAction()
  const discover = () =>
    a.run(async () => {
      const selection: BatchInput =
        mode === 'dates'
          ? {
              base_uri: base,
              dates: dates
                .trim()
                .split(/[\s,]+/)
                .filter(Boolean),
            }
          : {
              paths: paths
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean),
            }
      setSnapshot(discoverDataset(db, p, name, selection, parentId))
    })
  const save = () =>
    a.run(async () => {
      if (!snapshot) throw Error('Inspect the Parquet files first.')
      await transaction((d) => {
        const version =
          1 + Math.max(0, ...d.datasets.filter((x) => x.projectId === p.id).map((x) => x.version))
        const key = datasetKey(snapshot, d.datasets)
        const family = d.datasets.filter((item) => item.projectId === p.id && datasetKey(item, d.datasets) === key)
        const matching = family.find((item) => definitionContract(item) === definitionContract(snapshot))
        const revision = matching ? definitionVersion(matching, d.datasets) :
          1 + Math.max(0, ...family.map((item) => definitionVersion(item, d.datasets)))
        d.datasets.push({ ...snapshot, version, datasetKey: key, definitionVersion: revision })
      })
      notify('Dataset snapshot registered.')
      replace({ type: 'dataset', id: snapshot.id })
    })
  return (
    <div className="stack">
      <Note>
        Preview a batch using simulated Parquet metadata. Download the input list for the ingester.
        {db.mode === 'live' && ' Register its published receipt to add the actual snapshot to this workspace.'}
      </Note>
      <Field label="Dataset name">
        <input
          value={name}
          placeholder="Patient encounter snapshot"
          onChange={(e) => {
            setName(e.target.value)
            setSnapshot(undefined)
          }}
        />
      </Field>
      <Field label="Select inputs by">
        <select
          value={mode}
          onChange={(e) => {
            setMode(e.target.value as typeof mode)
            setSnapshot(undefined)
            a.setError('')
          }}
        >
          <option value="dates">Partition dates</option>
          <option value="paths">GCS paths</option>
        </select>
      </Field>
      {mode === 'dates' ? (
        <>
          <Field
            label="Base GCS folder"
            help="The folder containing the event_date=YYYY-MM-DD partitions."
          >
            <input
              className="mono"
              value={base}
              onChange={(e) => {
                setBase(e.target.value)
                setSnapshot(undefined)
              }}
            />
          </Field>
          <Field
            label="Partition dates"
            help="Enter YYYY-MM-DD dates, one per line or separated by commas."
          >
            <textarea
              className="mono"
              rows={4}
              value={dates}
              onChange={(e) => {
                setDates(e.target.value)
                setSnapshot(undefined)
              }}
            />
          </Field>
        </>
      ) : (
        <Field
          label="GCS paths"
          help="One complete Parquet object or folder per line. End folder paths with /."
        >
          <textarea
            className="mono"
            rows={4}
            value={paths}
            onChange={(e) => {
              setPaths(e.target.value)
              setSnapshot(undefined)
            }}
          />
        </Field>
      )}
      <div>
        <Button icon={ScanLine} disabled={a.busy} onClick={discover}>
          {a.busy ? 'Inspecting…' : 'Discover & inspect'}
        </Button>
      </div>
      {snapshot && (
        <>
          <h3>Simulated snapshot preview</h3>
          {snapshot.inputList && <BatchDetails selection={snapshot.inputList} open />}
          <div className="stat-strip">
            <div>
              <strong>{snapshot.files.length}</strong>
              <span>Parquet files</span>
            </div>
            <div>
              <strong>{snapshot.rows.toLocaleString()}</strong>
              <span>Rows</span>
            </div>
            <div>
              <strong>{snapshot.patients.toLocaleString()}</strong>
              <span>Unique patients</span>
            </div>
          </div>
          <div className="form-grid">
            {(['target', 'patientColumn', 'timeColumn'] as const).map((key, i) => (
              <Field key={key} label={['Target column', 'Patient ID column', 'Timestamp column'][i]}>
                <select
                  value={snapshot[key]}
                  onChange={(e) => setSnapshot({ ...snapshot, [key]: e.target.value })}
                >
                  {i > 0 && <option value="">Unspecified</option>}
                  {snapshot.schema
                    .filter((c) =>
                      i === 0
                        ? c.role === 'target' || c.type === 'FLOAT64'
                        : c.role === (i === 1 ? 'identifier' : 'timestamp'),
                    )
                    .map((c) => (
                      <option key={c.name}>{c.name}</option>
                    ))}
                </select>
              </Field>
            ))}
          </div>
          <SchemaTable d={snapshot} />
          <small className="muted">
            {snapshot.start} – {snapshot.end} · Labels through {snapshot.availableThrough}
          </small>
        </>
      )}
      <ErrorBox text={a.error} />
      {snapshot && db.mode === 'demo' && (
        <div className="form-footer">
          <Button variant="primary" icon={FileCheck2} disabled={a.busy} onClick={save}>
            Register Snapshot
          </Button>
        </div>
      )}
    </div>
  )
}
type Preview = ReturnType<typeof splitPreview>
function PartitionPreview({ preview, config }: { preview: Preview; config: SplitConfig }) {
  const total = preview.stats.reduce((sum, s) => sum + s.rows, 0)
  const timeline =
    config.strategy === 'time'
      ? { first: Date.parse(config.windows[0][0]), last: Date.parse(config.windows[2][1]) + 86400000 }
      : undefined
  return (
    <div className="partition-preview">
      <div className="card-heading">
        <h3>Partition preview</h3>
        <span className="pill slate">Simulated</span>
      </div>
      {timeline && config.strategy === 'time' ? (
        <div className="timeline">
          <div className="timeline-dates">
            <span>{config.windows[0][0]}</span>
            <span>{config.windows[2][1]}</span>
          </div>
          <div
            className="time-track"
            role="img"
            aria-label={
              'Chronological windows: ' +
              config.windows.map((w, i) => partitions[i] + ' ' + w.join(' to ')).join(', ')
            }
          >
            {config.windows.map(([start, end], i) => (
              <i
                key={i}
                className={'part-' + i}
                style={{
                  left:
                    (100 * (Date.parse(start) - timeline.first)) / (timeline.last - timeline.first) +
                    '%',
                  width:
                    (100 * (Date.parse(end) + 86400000 - Date.parse(start))) /
                      (timeline.last - timeline.first) +
                    '%',
                }}
              />
            ))}
          </div>
        </div>
      ) : (
        <div className="partition-bar" aria-hidden="true">
          {preview.stats.map((s, i) => (
            <i key={s.name} className={'part-' + i} style={{ width: (100 * s.rows) / total + '%' }} />
          ))}
        </div>
      )}
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Partition</th>
              {config.strategy === 'time' && <th>Window</th>}
              <th>Rows</th>
              <th>Unique patients</th>
            </tr>
          </thead>
          <tbody>
            {preview.stats.map((s, i) => (
              <tr key={s.name}>
                <td>
                  <span className={'partition-dot part-' + i} />
                  {s.name}
                </td>
                {config.strategy === 'time' && <td>{config.windows[i].join(' – ')}</td>}
                <td>{s.rows.toLocaleString()}</td>
                <td>{s.patients.toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="preview-note">
        <CheckCircle2 size={16} />
        {config.strategy === 'patient'
          ? 'Zero patient overlap across partitions.'
          : preview.sharedPatients.toLocaleString() +
            ' held-out patients also occur in earlier windows. Labels cover the selected horizon.'}
      </div>
    </div>
  )
}
export function SplitEditor({ datasetId, assignmentId }: { datasetId?: string; assignmentId?: string }) {
  const { db, p } = useWorkspace()
  const sets = db.datasets.filter((d) => d.projectId === p.id).toReversed()
  const active = db.evaluations.find((e) => e.id === activePolicy(db, p).evaluationId)
  const [id, setId] = useState(datasetId ?? active?.datasetId ?? sets[0].id)
  const d = byId(sets, id)
  return (
    <div className="stack">
      <Field label="Dataset snapshot">
        <select value={id} onChange={(e) => setId(e.target.value)}>
          {sets.map((s) => <option key={s.id} value={s.id}>{dsName(db, s.id)}</option>)}
        </select>
      </Field>
      {d.published ? <PublishedHoldout key={id} dataset={d} assignmentId={assignmentId} /> : <SimulatedSplit key={id} d={d} />}
    </div>
  )
}

function SimulatedSplit({ d }: { d: Dataset }) {
  const { db, p, replace, notify } = useWorkspace()
  const id = d.id
  const initialParent = (dataset: Dataset) =>
    db.assignments.findLast((a) => a.datasetId === dataset.parentId)
  function editableConfig(assignmentId: string) {
    const def = byId(db.definitions, assignmentId)
    if (def.config.strategy === 'registered')
      throw Error('Choose a simulated split definition for this editor.')
    return structuredClone(def.config)
  }
  const parent = initialParent(d)
  const [baseId, setBaseId] = useState(parent?.id || ''),
    [name, setName] = useState(parent?.name || 'Cohort holdout')
  const [conf, setConf] = useState<SplitConfig>(
    parent ? editableConfig(parent.definitionId) : defaultSplit(d, p),
  )
  const [preview, setPreview] = useState<Preview>(),
    action = useAction()
  function change(c: SplitConfig) {
    setConf(c)
    setPreview(undefined)
    setBaseId('')
    action.setError('')
  }
  function strategy(type: 'patient' | 'time') {
    change(
      type === 'patient'
        ? { strategy: 'patient', column: d.patientColumn, seed: 42, proportions: [70, 15, 15] }
        : { ...defaultSplit(d, { ...p, kind: 'Time series forecasting' }) },
    )
  }
  return (
    <div className="stack">
      <div className="form-grid">
        <Field label="Split name">
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>

      </div>
      <div className="choice-row">
        {(['patient', 'time'] as const).map((s) => (
          <button
            className={'choice-card ' + (conf.strategy === s ? 'chosen' : '')}
            key={s}
            onClick={() => strategy(s)}
          >
            {s === 'patient' ? <Users size={21} /> : <CalendarRange size={21} />}
            <strong>{s === 'patient' ? 'Patient ID split' : 'Time series split'}</strong>
            <span>
              {s === 'patient'
                ? 'Keep each patient in one partition.'
                : 'Partition records by chronological windows.'}
            </span>
          </button>
        ))}
      </div>
      {parent && (
        <Field label="Membership policy">
          <select
            value={baseId}
            onChange={(e) => {
              setBaseId(e.target.value)
              setPreview(undefined)
              if (e.target.value) setConf(editableConfig(parent.definitionId))
            }}
          >
            <option value={parent.id}>Preserve membership from {splitName(db, parent.id)}</option>
            <option value="">Create a new split definition</option>
          </select>
        </Field>
      )}
      {conf.strategy === 'patient' ? (
        <>
          <div className="form-grid">
            <Field label="Patient ID column">
              <select value={conf.column} onChange={(e) => change({ ...conf, column: e.target.value })}>
                <option value="">Choose a column</option>
                {d.schema
                  .filter((c) => c.role === 'identifier')
                  .map((c) => (
                    <option key={c.name}>{c.name}</option>
                  ))}
              </select>
            </Field>
            <Field label="Random seed">
              <input
                type="number"
                value={conf.seed}
                onChange={(e) => change({ ...conf, seed: e.target.valueAsNumber })}
              />
            </Field>
          </div>
          <div className="form-grid three">
            {partitions.map((part, i) => (
              <Field key={part} label={part + ' (%)'}>
                <input
                  type="number"
                  min="0.01"
                  step="any"
                  value={Number.isFinite(conf.proportions[i]) ? conf.proportions[i] : ''}
                  onChange={(e) => {
                    const v = [...conf.proportions] as [number, number, number]
                    v[i] = e.target.valueAsNumber
                    change({ ...conf, proportions: v })
                  }}
                />
              </Field>
            ))}
          </div>
          <Note>
            Training fits the model. Validation helps choose it. Held-out evaluation compares finished
            models. All visits for one patient stay together. On a new snapshot, preserve the previous
            membership to keep returning patients in the same group.
          </Note>
        </>
      ) : (
        <>
          <div className="form-grid">
            <Field label="Timestamp column">
              <select value={conf.column} onChange={(e) => change({ ...conf, column: e.target.value })}>
                <option value="">Choose a column</option>
                {d.schema
                  .filter((c) => c.role === 'timestamp')
                  .map((c) => (
                    <option key={c.name}>{c.name}</option>
                  ))}
              </select>
            </Field>
            <Field label="Minimum gap (days)">
              <input
                type="number"
                value={conf.gap}
                onChange={(e) => change({ ...conf, gap: e.target.valueAsNumber })}
              />
            </Field>
          </div>
          <div className="window-list">
            {partitions.map((part, i) => (
              <div key={part}>
                <strong>{part}</strong>
                {[0, 1].map((side) => (
                  <input
                    key={side}
                    type="date"
                    aria-label={part + (side ? ' end' : ' start')}
                    value={conf.windows[i][side]}
                    onChange={(e) => {
                      const windows = structuredClone(conf.windows)
                      windows[i][side] = e.target.value
                      change({ ...conf, windows })
                    }}
                  />
                ))}
              </div>
            ))}
          </div>
          <div className="form-grid">
            <Field label="Prediction horizon (days)">
              <input
                type="number"
                value={conf.horizon}
                onChange={(e) => change({ ...conf, horizon: e.target.valueAsNumber })}
              />
            </Field>
            <Field label="Labels available through">
              <input
                type="date"
                value={conf.availableThrough}
                onChange={(e) => change({ ...conf, availableThrough: e.target.value })}
              />
            </Field>
          </div>
          <Note>
            Windows separate records by time. The same patient may occur in multiple periods. Snapshot
            coverage is {d.start} through {d.end}.
          </Note>
        </>
      )}
      <ErrorBox text={action.error} />
      <div>
        <Button
          icon={ScanLine}
          onClick={() =>
            action.run(() =>
              setPreview(
                splitPreview(
                  d,
                  conf,
                  baseId ? db.manifests[byId(db.assignments, baseId).manifest] : undefined,
                ),
              ),
            )
          }
        >
          Preview Partitions
        </Button>
      </div>
      {preview && <PartitionPreview preview={preview} config={conf} />}
      <div className="form-footer">
        <Button
          variant="primary"
          disabled={!preview || action.busy}
          onClick={() =>
            action.run(async () => {
              const assignment = await transaction((draft) =>
                saveSplit(draft, id, name, conf, baseId || undefined),
              )
              notify('Split assignment and membership manifest saved.')
              replace({ type: 'assignment', id: assignment.id })
            })
          }
        >
          Save Split Version
        </Button>
      </div>
    </div>
  )
}
export function AssignmentDetail({ id }: { id: string }) {
  const { db, show } = useWorkspace(),
    a = byId(db.assignments, id),
    def = byId(db.definitions, a.definitionId),
    d = byId(db.datasets, a.datasetId)
  const [preview] = useState(() =>
    def.config.strategy === 'registered'
      ? undefined
      : splitPreview(d, def.config, db.manifests[a.manifest]),
  )
  return (
    <div className="stack">
      <KeyValues
        rows={[
          [
            'Dataset snapshot',
            <TextLink onClick={() => show({ type: 'dataset', id: d.id })}>{dsName(db, d.id)}</TextLink>,
          ],
          ['Split definition', def.id],
          ['Assignment version', a.id],
          ['Strategy', strategyName(def.config)],
          ['Membership manifest', <ArtifactPath value={a.manifest} />],
          ['Manifest generation', a.generation],
          ['Created', fmtDate(a.createdAt, true)],
        ]}
      />
      {def.config.strategy === 'registered' ? (
        <PublishedMembership assignment={a} config={def.config} />
      ) : (
        preview && <PartitionPreview preview={preview} config={def.config} />
      )}
      <Button onClick={() => show({ type: 'evaluation', assignmentId: a.id })}>Set up evaluation with this split</Button>
      <details>
        <summary>Split settings</summary>
        <pre>{JSON.stringify(def.config, null, 2)}</pre>
      </details>
      <Lineage assignmentId={id} />
    </div>
  )
}
export function EvaluationEditor({ assignmentId }: { assignmentId?: string }) {
  const { db, p, replace, notify } = useWorkspace(),
    assignments = db.assignments.filter((a) => a.projectId === p.id)
  const [split, setSplit] = useState(assignmentId ?? assignments.at(-1)!.id),
    [scoring, setScoring] = useState('scoring-v1'),
    [activate, setActivate] = useState(true),
    a = useAction()
  return (
    <div className="stack">
      <Note>
        Choose the examples to test and the scoring method to use. Saving a version lets you repeat that test on future models. The active version is used for new champion comparisons.
      </Note>
      <Field label="Saved split assignment">
        <select value={split} onChange={(e) => setSplit(e.target.value)}>
          {assignments.map((s) => (
            <option value={s.id} key={s.id}>
              {splitName(db, s.id)} · {dsName(db, s.datasetId)}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Scoring version">
        <input value={scoring} onChange={(e) => setScoring(e.target.value)} />
      </Field>
      <label className="check">
        <input type="checkbox" checked={activate} onChange={(e) => setActivate(e.target.checked)} />
        Use as the active evaluation in a new policy version
      </label>
      <ErrorBox text={a.error} />
      <div className="form-footer">
        <Button
          variant="primary"
          disabled={a.busy}
          onClick={() =>
            a.run(async () => {
              const ev = await transaction((d) => {
                const project = byId(d.projects, p.id),
                  ev = addEvaluation(d, project, split, scoring),
                  old = activePolicy(d, project)
                if (activate)
                  setPolicy(d, project, {
                    metric: old.metric,
                    label: old.label,
                    direction: old.direction,
                    mode: old.mode,
                    threshold: old.threshold,
                    evaluationId: ev.id,
                  })
                return ev
              })
              notify(
                db.evaluations.some((v) => v.id === ev.id)
                  ? 'Matching evaluation version reused.'
                  : 'Evaluation version registered.',
              )
              replace({ type: 'evaluationInfo', id: ev.id })
            })
          }
        >
          Save Evaluation Version
        </Button>
      </div>
    </div>
  )
}
export function EvaluationDetail({ id }: { id: string }) {
  const { db, show } = useWorkspace(),
    ev = byId(db.evaluations, id),
    split = byId(db.assignments, ev.assignmentId)
  return (
    <div className="stack">
      <p>This version records which observations to test and how to score predictions. The results below belong to models evaluated with these settings.</p>
      <KeyValues
        rows={[
          ['Evaluation version', id],
          [
            'Dataset snapshot',
            <TextLink onClick={() => show({ type: 'dataset', id: ev.datasetId })}>
              {dsName(db, ev.datasetId)}
            </TextLink>,
          ],
          [
            'Membership',
            <TextLink onClick={() => show({ type: 'assignment', id: split.id })}>
              {splitName(db, split.id)}
            </TextLink>,
          ],
          ['Held-out rows', split.stats[2].rows.toLocaleString()],
          ['Target', ev.target],
          ['Prediction horizon', ev.horizon + ' days'],
          ['Scoring configuration', ev.scoringId],
          ['Created', fmtDate(ev.createdAt, true)],
        ]}
      />
      <h3>Recorded evaluations</h3>
      {db.jobs
        .filter((j) => j.evaluationId === id)
        .map((j) => (
          <div className="list-line" key={j.id}>
            <TextLink onClick={() => show({ type: 'model', id: j.modelId })}>
              {byId(db.models, j.modelId).name}
            </TextLink>
            <span>
              {j.score ?? j.state} · {j.metric}
            </span>
          </div>
        ))}
      {!db.jobs.some((j) => j.evaluationId === id) && (
        <p className="muted">Jobs will start when a challenger needs comparable scores.</p>
      )}
    </div>
  )
}
