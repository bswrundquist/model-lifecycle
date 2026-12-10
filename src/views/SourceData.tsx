import { Fragment, useEffect, useRef, useState } from 'react'
import { Activity, AlertTriangle, ArrowRight, Cloud, Code2, Download, Files } from 'lucide-react'
import type { FeedMonitoring, MonitoringStatus, SourceCatalog, SourceFile } from '../domain/sourceData'
import { Snippet } from '../components/Snippet'
import type { Environment } from '../domain/types'
import { feedDescriptions } from '../domain/sourceData'

export const environments = { dev: 'Dev', qa: 'QA', prod: 'Prod' } as const

function displayName(key: string) {
  const words = key.replaceAll(/[-_]/g, ' ')
  return words[0].toUpperCase() + words.slice(1)
}

function monthLabel(month: string) {
  return new Date(month + '-01T00:00:00Z').toLocaleDateString('en-US', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

function nextMonth(month: string) {
  const [year, index] = month.split('-').map(Number)
  return index === 12 ? year + 1 + '-01' : year + '-' + String(index + 1).padStart(2, '0')
}

function ColumnDictionary({ file, id }: { file: SourceFile; id: string }) {
  const keys = new Set(file.key ?? [])
  return (
    <div className="column-dictionary" id={id}>
      {file.issues && (
        <p className="column-issues">
          <AlertTriangle size={15} aria-hidden="true" /> <span><strong>Known issues.</strong> {file.issues} The feed monitor counts them each month.</span>
        </p>
      )}
      <div className="table-scroll">
        <table className="column-table">
          <caption className="sr-only">Columns in {displayName(file.name)}</caption>
          <thead>
            <tr>
              <th scope="col">Column</th>
              <th scope="col">Type</th>
              <th scope="col">Meaning</th>
              <th scope="col">Missing</th>
              <th scope="col">Example</th>
            </tr>
          </thead>
          <tbody>
            {file.columns?.map((column) => (
              <tr key={column.name}>
                <th scope="row">
                  <code>{column.name}</code>
                  {keys.has(column.name) && <span className="count-chip">Key</span>}
                </th>
                <td>
                  {column.kind ?? column.type}
                  {column.kind && <small>{column.type}</small>}
                </td>
                <td>{column.description || '—'}</td>
                <td>{(column.nulls ?? 0).toLocaleString()}</td>
                <td>{column.example == null ? '—' : <code>{column.example}</code>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function MonthlyFiles({
  data,
  environment,
  selectedMonth,
  changeMonth,
  busy,
}: {
  data: SourceCatalog
  environment: Environment
  selectedMonth: string
  changeMonth: (month: string) => void
  busy: boolean
}) {
  const { files, month, months } = data
  const order = Object.keys(feedDescriptions)
  const rank = (name: string) => (order.includes(name) ? order.indexOf(name) : order.length)
  const sorted = [...files].sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
  const [open, setOpen] = useState<Set<string>>(() => new Set())
  return (
    <section className="card table-card source-files" aria-label="Monthly Parquet files">
      <div className="card-heading">
        <div>
          <h2>
            <Files size={18} /> Monthly Parquet files
          </h2>
          {month && (
            <p>
              Local synthetic data · {months.length} months · {monthLabel(months[0])} –{' '}
              {monthLabel(months[months.length - 1])}
            </p>
          )}
        </div>
        <div className="source-period">
          {month && (
            <div>
              <label htmlFor="catalog-month">Month</label>
              <select
                id="catalog-month"
                value={selectedMonth || month}
                onChange={(e) => changeMonth(e.target.value)}
              >
                {months.toReversed().map((value) => (
                  <option key={value} value={value}>
                    {monthLabel(value)}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      </div>
      {busy ? (
        <p role="status" className="source-message">
          Reading monthly files…
        </p>
      ) : (
        <>
          {Object.keys(data.encounterTypes).length > 0 && (
            <p className="source-kinds">
              <strong>Encounter types</strong>
              {Object.entries(data.encounterTypes).map(([kind, count]) => (
                <span key={kind}>
                  {displayName(kind)} <b>{count.toLocaleString()}</b>
                </span>
              ))}
            </p>
          )}
          {month ? (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Source</th>
                    <th scope="col">Rows</th>
                    <th scope="col">Patients</th>
                    <th scope="col">File</th>
                  </tr>
                </thead>
                <tbody>
                  {sorted.map((file) => {
                    const label = displayName(file.name)
                    const params = new URLSearchParams({ environment, month })
                    const expanded = open.has(file.name)
                    const dictionary = 'columns-' + file.name
                    return (
                      <Fragment key={file.name}>
                        <tr>
                          <td>
                            <strong>{label}</strong>
                            <small>{file.grain ?? feedDescriptions[file.name]}</small>
                            {file.key?.length ? (
                              <small className="feed-keys">
                                Key <code>{file.key.join(' + ')}</code>
                                {file.joins?.map((join) => (
                                  <span key={join.table}>
                                    {' '}· joins {displayName(join.table).toLowerCase()} on <code>{join.on.join(' + ')}</code>
                                  </span>
                                ))}
                              </small>
                            ) : null}
                            {file.columns?.length ? (
                              <button
                                type="button"
                                className="inline-link feed-columns-toggle"
                                aria-expanded={expanded}
                                aria-controls={expanded ? dictionary : undefined}
                                onClick={() =>
                                  setOpen((current) => {
                                    const next = new Set(current)
                                    if (next.has(file.name)) next.delete(file.name)
                                    else next.add(file.name)
                                    return next
                                  })
                                }
                              >
                                {expanded ? 'Hide' : 'Show'} {file.columns.length} columns
                                <span className="sr-only"> in {label}</span>
                              </button>
                            ) : null}
                            {file.months.length < months.length && (
                              <small>Available in {file.months.map(monthLabel).join(', ')}</small>
                            )}
                          </td>
                          <td>{file.rows?.toLocaleString() ?? '—'}</td>
                          <td>{file.patients?.toLocaleString() ?? '—'}</td>
                          <td>
                            {file.rows === null ? (
                              'Unavailable'
                            ) : (
                              <a
                                className="source-download"
                                href={
                                  '/api/source-data/' +
                                  encodeURIComponent(file.name) +
                                  '.parquet?' +
                                  params
                                }
                                download
                                aria-label={'Download ' + label + ' Parquet'}
                              >
                                <Download size={15} aria-hidden="true" />
                                <span>Parquet</span>
                              </a>
                            )}
                          </td>
                        </tr>
                        {expanded && (
                          <tr className="column-row">
                            <td colSpan={4}>
                              <ColumnDictionary file={file} id={dictionary} />
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="source-message">No monthly files found in {environments[environment]}.</p>
          )}
        </>
      )}
    </section>
  )
}

function Snapshot({
  source,
  projectAction,
}: {
  source: SourceCatalog['published'][number]
  projectAction?: { label: string; onClick: () => void }
}) {
  return (
    <article className="catalog-snapshot">
      <div>
        <div className="catalog-snapshot-heading">
          <h3>
            {source.name} · {source.horizon}-day horizon · {source.owner}
          </h3>
          {source.activeDevInput && <span className="badge green">Active Dev training input</span>}
          {source.shared && <span className="badge">Earlier shared project</span>}
        </div>
        <p>
          Target <code>{source.target}</code>
        </p>
        <p>
          {source.start} – {source.end} · {source.rows.toLocaleString()} rows ·{' '}
          {source.objects.toLocaleString()} Parquet files
        </p>
        <p>
          Row key <code>{source.grain.join(' + ')}</code>
        </p>
      </div>
      <div className="catalog-links">
        {projectAction && (
          <button type="button" className="btn secondary small" onClick={projectAction.onClick}>
            {projectAction.label}
          </button>
        )}
        <a href={'/datasets/' + source.receipt.split('/').map(encodeURIComponent).join('/')}>
          View snapshot receipt
        </a>
        <a
          href={
            'https://console.cloud.google.com/storage/browser/' +
            source.root.slice(5).split('/').map(encodeURIComponent).join('/')
          }
          target="_blank"
          rel="noreferrer"
        >
          Open in Cloud Storage
        </a>
      </div>
    </article>
  )
}

function PublishedSnapshots({
  sources,
  environment,
  actionFor,
}: {
  sources: SourceCatalog['published']
  environment: Environment
  actionFor?: (source: SourceCatalog['published'][number]) => { label: string; onClick: () => void } | undefined
}) {
  const inEnvironment = sources.filter((s) => s.environment === environment)
  const order = (list: typeof sources) =>
    list.sort(
      (a, b) =>
        a.horizon - b.horizon ||
        Number(b.activeDevInput) - Number(a.activeDevInput) ||
        a.owner.localeCompare(b.owner),
    )
  const selected = order(inEnvironment.filter((s) => !s.shared))
  const earlier = order(inEnvironment.filter((s) => s.shared))
  const unassigned = sources.filter((s) => !s.environment)
  return (
    <section className="card table-card" aria-label="Published snapshots">
      <div className="card-heading">
        <div>
          <h2>
            <Cloud size={18} /> Published snapshots
          </h2>
          <p>
            Model-ready patient-day feature tables aggregated from the monthly encounter feeds above and frozen in Cloud
            Storage. Each horizon has its own target column and patient-and-time split receipt for training and evaluation.
          </p>
        </div>
      </div>
      {selected.length ? (
        selected.map((source) => <Snapshot key={source.receipt} source={source} projectAction={actionFor?.(source)} />)
      ) : (
        <p className="source-message">
          No published snapshot receipts for {environments[environment]}.
        </p>
      )}
      {earlier.length > 0 && (
        <details className="earlier-snapshots">
          <summary>Earlier copies in the shared project ({earlier.length})</summary>
          <p className="source-message">
            These receipts are from the shared project that {environments[environment]} used before its own project. They
            stay available for history and earlier models.
          </p>
          {earlier.map((source) => (
            <Snapshot key={source.receipt} source={source} projectAction={actionFor?.(source)} />
          ))}
        </details>
      )}
      {unassigned.length > 0 && (
        <details>
          <summary>Receipts with an unassigned environment ({unassigned.length})</summary>
          {unassigned.map((source) => (
            <Snapshot key={source.receipt} source={source} projectAction={actionFor?.(source)} />
          ))}
        </details>
      )}
    </section>
  )
}

const driftTone: Record<MonitoringStatus, string> = { stable: 'green', watch: 'amber', investigate: 'amber', drift: 'red' }
const driftLabel: Record<MonitoringStatus, string> = { stable: 'Stable', watch: 'Watch', investigate: 'Investigate', drift: 'Drift' }
const percent = (value: number, digits = 1) => (value * 100).toFixed(digits) + '%'

function MonitoringSummary({ report }: { report: FeedMonitoring }) {
  const { summary } = report
  const findings = [
    ...summary.drifted.map((label) => label + ' drifted'),
    ...summary.quality.map((label) => label + ' above ' + percent(report.thresholds.qualityRate, 0)),
    ...(summary.volume === 'investigate' ? ['Row volume changed more than ' + percent(report.thresholds.volumeChange, 0) + ' from the previous month'] : []),
    ...summary.watch.map((label) => label + ' moved (watch)'),
  ]
  return (
    <div className={'monitoring-summary ' + driftTone[summary.status]} role="status">
      <span className={'badge ' + driftTone[summary.status]}>{driftLabel[summary.status]}</span>
      <p>
        <strong>{monthLabel(summary.month)} compared with {monthLabel(report.reference)}.</strong>{' '}
        {findings.length ? findings.join(' · ') : 'All monitored inputs, volumes and quality rules are within tolerance.'}
      </p>
    </div>
  )
}

function FeedMonitoringPanel({ environment, months, focus }: { environment: Environment; months: string[]; focus?: boolean }) {
  const [reference, setReference] = useState('')
  const [state, setState] = useState<{ key: string; report?: FeedMonitoring; error?: string }>()
  const query = new URLSearchParams({ environment, ...(reference && { reference }) }).toString()
  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/source-data/monitoring?' + query, { signal: controller.signal })
      .then(async (response) => {
        if (!response.headers.get('Content-Type')?.includes('application/json'))
          throw Error('Open the catalog through the local dev or preview server.')
        const body = await response.json()
        if (!response.ok) throw Error(body.error || 'Could not compute feed monitoring.')
        setState({ key: query, report: body })
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setState({ key: query, error: error instanceof Error ? error.message : 'Feed monitoring unavailable.' })
      })
    return () => controller.abort()
  }, [query])
  const busy = state?.key !== query
  const report = state?.report
  const loaded = Boolean(report)
  const grid = useRef<HTMLDivElement>(null)
  // Earlier months scroll out of view behind the pinned reference column, so say they are there.
  const [overflows, setOverflows] = useState(false)
  useEffect(() => {
    // Open the grid on the latest month, the one that needs attention first.
    if (grid.current) grid.current.scrollLeft = grid.current.scrollWidth
    setOverflows(Boolean(grid.current && grid.current.scrollWidth > grid.current.clientWidth))
  }, [report])
  useEffect(() => {
    // The panel renders after its data loads, so the browser's own anchor jump has already happened.
    if (loaded && focus)
      document.getElementById('monitoring')?.scrollIntoView({ block: 'start' })
  }, [loaded, focus])
  return (
    <section id="monitoring" className="card table-card feed-monitoring" aria-labelledby="monitoring-heading">
      <div className="card-heading">
        <div>
          <h2 id="monitoring-heading">
            <Activity size={18} /> Feed monitoring
          </h2>
          <p>
            Population stability index (PSI) of model inputs against a reference month, row volume against the previous
            month, and data-quality rule rates. PSI below {report?.thresholds.watchPsi ?? 0.1} is stable; at{' '}
            {report?.thresholds.driftPsi ?? 0.25} or above it has drifted.
          </p>
        </div>
        <div className="source-period">
          <div>
            <label htmlFor="monitoring-reference">Reference month</label>
            <select id="monitoring-reference" value={reference || report?.reference || months[0]}
              onChange={(e) => setReference(e.target.value)}>
              {months.map((value) => <option key={value} value={value}>{monthLabel(value)}</option>)}
            </select>
          </div>
        </div>
      </div>
      {busy ? (
        <p role="status" className="source-message">Computing drift and quality for {environments[environment]}…</p>
      ) : state?.error || !report ? (
        <p role="alert" className="source-message">{state?.error}</p>
      ) : (
        <>
          <MonitoringSummary report={report} />
          {overflows && <p className="muted monitoring-scroll-hint">Showing the latest months. Scroll the grid sideways for earlier months.</p>}
          <div className="table-scroll" ref={grid} tabIndex={0} aria-label="Monthly monitoring grid">
            <table className="monitoring-grid">
              <caption className="sr-only">Monthly drift, volume and quality for {environments[environment]}</caption>
              <thead>
                <tr>
                  <th scope="col">Signal</th>
                  {report.months.map((month) => (
                    <th scope="col" key={month} aria-current={month === report.reference ? 'true' : undefined}
                      className={month === report.reference ? 'reference' : undefined}>
                      {monthLabel(month)}{month === report.reference && <small>Reference</small>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr className="monitoring-group"><th scope="rowgroup" colSpan={report.months.length + 1}><span>Input drift (PSI)</span></th></tr>
                {report.signals.map((signal) => (
                  <tr key={signal.key}>
                    <th scope="row">{signal.label}<small>{displayName(signal.feed)}</small></th>
                    {signal.values.map((value) => (
                      <td key={value.month} className={'psi ' + value.status + (value.month === report.reference ? ' reference' : '')}
                        title={driftLabel[value.status] + (value.median !== undefined ? ' · median ' + value.median : '')}>
                        {value.psi.toFixed(3)}<span className="sr-only"> {driftLabel[value.status]}</span>
                      </td>
                    ))}
                  </tr>
                ))}
                <tr className="monitoring-group"><th scope="rowgroup" colSpan={report.months.length + 1}><span>Volume</span></th></tr>
                {(['encounters', 'labs', 'diagnoses', 'medication_orders'] as const).map((feed) => (
                  <tr key={feed}>
                    <th scope="row">{displayName(feed)} rows</th>
                    {report.volume.map((month) => {
                      const change = month.change[feed]
                      const flagged = change !== null && Math.abs(change) > report.thresholds.volumeChange
                      return (
                        <td key={month.month} className={[flagged && 'flagged', month.month === report.reference && 'reference'].filter(Boolean).join(' ') || undefined}>
                          {month.rows[feed].toLocaleString()}
                          {change !== null && <small>{(change > 0 ? '+' : '') + percent(change, 0)}</small>}
                        </td>
                      )
                    })}
                  </tr>
                ))}
                <tr className="monitoring-group"><th scope="rowgroup" colSpan={report.months.length + 1}><span>Data quality (affected rows)</span></th></tr>
                {report.quality[0].checks.map((check, index) => (
                  <tr key={check.key}>
                    <th scope="row">{check.label}</th>
                    {report.quality.map((month) => {
                      const result = month.checks[index]
                      return (
                        <td key={month.month} className={[result.status === 'investigate' && 'flagged', month.month === report.reference && 'reference'].filter(Boolean).join(' ') || undefined}
                          title={percent(result.rate, 2) + ' of ' + result.rows.toLocaleString() + ' rows'}>
                          {result.count}
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="monitoring-cli">
            <Snippet
              label="Run the same report in a terminal"
              code={'uv run data/feed_monitoring.py ' + environment + (report.reference !== months[0] ? ' --reference ' + report.reference : '') + '\n# Full JSON for scripts\nuv run data/feed_monitoring.py ' + environment + ' --json > ' + environment + '-monitoring.json' + '\n# Scheduled alert: exit 2 and post to a webhook on drift\nuv run data/feed_monitoring.py ' + environment + ' --fail-on drift --webhook "$MONITORING_WEBHOOK_URL"'}
            >
              Run from the app folder. Flagged cells are marked <code>!</code> and watch cells <code>~</code>.
            </Snippet>
          </div>
        </>
      )}
    </section>
  )
}

function UsageExamples({ environment, month, latest }: { environment: Environment; month: string; latest: string }) {
  const folder = 'data/monthly_encounters/month=' + month + '/' + environment
  const polarsMonth = `import polars as pl

folder = "${folder}"
encounters = pl.read_parquet(f"{folder}/encounters.parquet")
labs = pl.read_parquet(f"{folder}/labs.parquet")

# Every lab belongs to one visit. Join on both IDs.
labs_with_visit = labs.join(
    encounters, on=["patient_id", "encounter_id"], how="left", validate="m:1"
)

# Final results only, without the seeded defects (duplicate row, missing and negative values).
clean = labs_with_visit.unique("lab_id").filter(
    pl.col("status") == "final", pl.col("result_value") >= 0
)
print(
    clean.group_by("encounter_type", "test_name")
    .agg(results=pl.len(), median=pl.col("result_value").median())
    .sort("encounter_type", "test_name")
)`
  const polarsMonths = `import polars as pl

# month=* reads every monthly folder; hive_partitioning adds a month column such as "${month}".
root = "data/monthly_encounters/month=*/${environment}"
encounters = pl.scan_parquet(f"{root}/encounters.parquet", hive_partitioning=True)
patients = pl.scan_parquet(f"{root}/patients.parquet", hive_partitioning=True)

# Patient IDs are stable across months. Join the roster by month and patient_id.
visits = encounters.join(patients, on=["month", "patient_id"], how="left", validate="m:1")
print(
    visits.group_by("month")
    .agg(visits=pl.len(), patients=pl.col("patient_id").n_unique(), median_age=pl.col("age_years").median())
    .sort("month")
    .collect()
)`
  const duckdb = `uv run --no-project --with duckdb python -c "
import duckdb
duckdb.sql('''
SELECT e.encounter_type, l.test_name, count(*) AS final_results,
       round(median(l.result_value), 2) AS median_result
FROM '${folder}/labs.parquet' AS l
JOIN '${folder}/encounters.parquet' AS e USING (patient_id, encounter_id)
WHERE l.status = 'final' AND l.result_value >= 0
GROUP BY ALL ORDER BY ALL
''').show()"`
  const download = `curl -fOJ 'http://${location.host}/api/source-data/labs.parquet?environment=${environment}&month=${month}'`
  const append = `# Writes matching Dev, QA and Prod files for the next month, then checks every month.
uv run data/monthly_encounters.py append ${nextMonth(latest)}
uv run data/monthly_encounters.py check
uv run data/feed_monitoring.py prod`
  const examples = [
    { key: 'polars', name: 'Polars', label: 'Python · Polars · join labs to their visits', code: polarsMonth,
      note: <>Save as <code>labs.py</code> and run <code>uv run --with polars labs.py</code>.</> },
    { key: 'months', name: 'Every month', label: 'Python · Polars · every month at once', code: polarsMonths,
      note: <>Reads all {monthLabel(month)} and earlier folders lazily. Run it like the Polars example.</> },
    { key: 'duckdb', name: 'DuckDB SQL', label: 'SQL · DuckDB', code: duckdb,
      note: <>Paste into a terminal. The SQL also works unchanged in any DuckDB client.</> },
    { key: 'download', name: 'Download', label: 'Download one file', code: download,
      note: <>Saves <code>{environment}-{month}-labs.parquet</code>. Replace <code>labs</code> with any feed name.</> },
    { key: 'append', name: 'Add a month', label: 'Add the next month', code: append,
      note: <>The latest month is {monthLabel(latest)}. The new month appears here when you reload the page.</> },
  ] as const
  const [tab, setTab] = useState<(typeof examples)[number]['key']>('polars')
  const selected = examples.find((example) => example.key === tab) ?? examples[0]
  return (
    <section className="card source-usage" aria-labelledby="usage-heading">
      <div className="card-heading">
        <div>
          <h2 id="usage-heading">
            <Code2 size={18} /> Use these files
          </h2>
          <p>
            Copy-ready examples for {environments[environment]} · {monthLabel(month)}, the environment and month selected
            above. Run them from the app folder with{' '}
            <a href="https://docs.astral.sh/uv/" target="_blank" rel="noreferrer">uv</a> installed.
          </p>
        </div>
      </div>
      <div className="tabs source-usage-tabs" role="group" aria-label="Example">
        {examples.map((example) => (
          <button key={example.key} type="button" aria-pressed={example.key === tab}
            className={example.key === tab ? 'selected' : ''} onClick={() => setTab(example.key)}>
            {example.name}
          </button>
        ))}
      </div>
      <div className="snippet-list">
        <Snippet label={selected.label} code={selected.code}>{selected.note}</Snippet>
      </div>
    </section>
  )
}

/**
 * The shared source data catalog. The standalone /source-data/ page and the in-app Source Data page both render it.
 * datasetsHref links on to a model project's datasets, when the catalog was opened from one.
 */
export function SourceCatalogView({
  initialEnvironment,
  focusMonitoring,
  datasetsHref,
  onEnvironment,
  snapshotAction,
}: {
  initialEnvironment?: string | null
  focusMonitoring?: boolean
  datasetsHref?: string
  onEnvironment?: (environment: Environment) => void
  snapshotAction?: (source: SourceCatalog['published'][number]) => { label: string; onClick: () => void } | undefined
}) {
  const [environment, setEnvironment] = useState<Environment>(() =>
    initialEnvironment && initialEnvironment in environments ? (initialEnvironment as Environment) : 'dev',
  )
  const [month, setMonth] = useState('')
  const [retry, setRetry] = useState(0)
  const [result, setResult] = useState<{
    key: string
    environment: Environment
    data?: SourceCatalog
    error?: string
  }>()
  const query = new URLSearchParams({ environment, ...(month && { month }) }).toString()
  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const response = await fetch('/api/source-data?' + query, { signal: controller.signal })
        if (!response.headers.get('Content-Type')?.includes('application/json'))
          throw Error('Open the catalog through the local dev or preview server.')
        if (!response.ok)
          throw Error((await response.json()).error || 'Could not read the source catalog.')
        const data: SourceCatalog = await response.json()
        if (!controller.signal.aborted) setResult({ key: query, environment, data })
      } catch (error) {
        if (!controller.signal.aborted)
          setResult({
            key: query,
            environment,
            error: error instanceof Error ? error.message : 'Source catalog unavailable.',
          })
      }
    }
    void load()
    return () => controller.abort()
  }, [query, environment, retry])
  // Keep controls mounted during a refresh so a keyboard user's focus is preserved.
  const busy = result?.key !== query
  return (
    <>
        <div className="page-title">
          <div>
            <h1>Source data catalog</h1>
            <p>Browse the monthly feeds shared by all model projects. Choose an environment to inspect coverage and download the original files.</p>
          </div>
          <div className="source-period">
            <div>
              <label htmlFor="catalog-environment">Environment</label>
              <select
                id="catalog-environment"
                value={environment}
                onChange={(e) => {
                  setEnvironment(e.target.value as Environment)
                  onEnvironment?.(e.target.value as Environment)
                  setMonth('')
                }}
              >
                {Object.entries(environments).map(([key, name]) => (
                  <option key={key} value={key}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>
        {!busy && result?.error ? (
          <div role="alert" className="callout error">
            {result.error}
            <button
              className="btn secondary"
              onClick={() => {
                setMonth('')
                setResult(undefined)
                setRetry((n) => n + 1)
              }}
            >
              Retry
            </button>
          </div>
        ) : result?.data && result.environment === environment ? (
          <>
            <MonthlyFiles
              data={result.data}
              environment={environment}
              selectedMonth={month}
              changeMonth={setMonth}
              busy={busy}
            />
            {result.data.month && (
              <UsageExamples
                environment={environment}
                month={result.data.month}
                latest={result.data.months[result.data.months.length - 1]}
              />
            )}
            {result.data.months.length > 0 && (
              <FeedMonitoringPanel key={environment} environment={environment} months={result.data.months} focus={focusMonitoring} />
            )}
            <PublishedSnapshots sources={result.data.published} environment={environment} actionFor={snapshotAction} />
            {datasetsHref && <a className="btn primary" href={datasetsHref}>
              Continue to datasets <ArrowRight size={16} aria-hidden="true" />
            </a>}
          </>
        ) : (
          <p role="status">Reading source files…</p>
        )}
    </>
  )
}
