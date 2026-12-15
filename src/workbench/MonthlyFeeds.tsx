import { useEffect, useState } from 'react'
import { Activity, ArrowLeft, ArrowRight, CalendarDays, Database, ListChecks, RefreshCw } from 'lucide-react'
import { Button, Empty } from '../components/ui'
import {
  changeFromPrevious,
  checkLabels,
  fileUri,
  keysOf,
  monthLabel,
  signalLabels,
  signalState,
  tableLabels,
  visitLabels,
  type MonthlyRef,
  type MonthlyReport,
} from '../monthlyReports'
import { useBoard } from './context'
import { request } from './api'
import { inScope, labelFor } from './lifecycle'
import { go, href } from './navigation'
import { Badge, Facts, Notice, Panel, Value } from './primitives'
import { Export } from './ResourcesPanel'
import './monthly.css'

type Table = keyof typeof tableLabels
const number = (value: number) => value.toLocaleString('en-US')
const percent = (value: number) =>
  value.toLocaleString('en-US', { style: 'percent', maximumFractionDigits: 2 })
const delta = (value: number | null) =>
  value === null ? 'No prior month' : (value > 0 ? '+' : '') + percent(value)

function DeliveryReport({ report, registration }: { report: MonthlyReport; registration: MonthlyRef }) {
  const { state, route, scope } = useBoard()
  const table = keysOf(tableLabels).find((k) => k === route.feed) ?? 'encounters'
  const { months, limits } = report
  const index = route.month ? months.findIndex((m) => m.month === route.month) : months.length - 1
  const destination = (month?: string, feed: Table = table) => ({
    ...scope,
    filter: 'monthly',
    id: registration.id,
    month,
    feed,
  })
  if (index < 0)
    return (
      <Notice tone="warn">
        This month is outside the registered delivery.{' '}
        <a href={href('source', destination())}>Open the latest month</a>
      </Notice>
    )
  const current = months[index]
  const prior = months[index - 1]
  const start = Math.max(0, Math.min(index - 5, months.length - 12))
  const visible = months.slice(start, start + 12)
  const maximum = Math.max(...visible.map((m) => m.files[table].rows))
  const signals = keysOf(signalLabels).sort((a, b) => current.psi[b] - current.psi[a])
  const warning = signals.filter((k) => current.psi[k] >= limits.watch).length
  const quality = keysOf(checkLabels).filter(
    (k) => current.checks[k].count / current.checks[k].rows > limits.quality,
  ).length
  const model = state.models.find((m) => m.id === registration.model)
  const change = (key: Table) => changeFromPrevious(current.files[key].rows, prior?.files[key].rows)
  const monthLink = (n: number) => href('source', destination(months[n].month))
  return (
    <>
      <Panel
        title="Monthly encounters"
        icon={CalendarDays}
        aside={
          <div className="wb-month-picker">
            {index > 0 && (
              <a aria-label="Previous month" className="btn secondary small" href={monthLink(index - 1)}>
                <ArrowLeft size={15} />
              </a>
            )}
            <select
              aria-label="Delivery month"
              value={current.month}
              onChange={(event) => go('source', destination(event.target.value))}
            >
              {months.map((m) => (
                <option key={m.month} value={m.month}>
                  {monthLabel(m.month)}
                </option>
              ))}
            </select>
            {index < months.length - 1 && (
              <a aria-label="Next month" className="btn secondary small" href={monthLink(index + 1)}>
                <ArrowRight size={15} />
              </a>
            )}
          </div>
        }
      >
        <div className="wb-pad wb-stack">
          <div className="wb-meta">
            <Badge tone="info">Synthetic · {labelFor(state, registration.environment)}</Badge>
            <span>{report.publisher}</span>
            <span>
              {months.length} months · {monthLabel(months[0].month)} – {monthLabel(months.at(-1)!.month)}
            </span>
            <span>Access via {model?.name ?? registration.model}</span>
          </div>
          <div className="wb-month-figures">
            <div>
              <strong>{number(current.files.patients.rows)}</strong>
              <span>Roster patients</span>
            </div>
            <div>
              <strong>{number(current.activePatients)}</strong>
              <span>Patients with visits</span>
            </div>
            <div>
              <strong>{number(current.files.encounters.rows)}</strong>
              <span>Encounters</span>
            </div>
            <div>
              <strong>{number(current.files.labs.rows)}</strong>
              <span>Lab rows</span>
            </div>
          </div>
          <div className="wb-between">
            <h3>Monthly volume</h3>
            <select
              aria-label="Volume by feed"
              className="wb-month-select"
              value={table}
              onChange={(event) => go('source', destination(current.month, event.target.value as Table))}
            >
              {keysOf(tableLabels).map((k) => (
                <option key={k} value={k}>
                  {tableLabels[k]}
                </option>
              ))}
            </select>
          </div>
          <div className="wb-month-chart" role="group" aria-label={tableLabels[table] + ' rows by month'}>
            {visible.map((m, i) => {
              const rows = m.files[table].rows
              const label = monthLabel(m.month) + ' · ' + number(rows) + ' rows'
              return (
                <a
                  key={m.month}
                  href={monthLink(start + i)}
                  aria-current={index === start + i ? 'date' : undefined}
                  title={label}
                  aria-label={label}
                >
                  <span className="wb-month-rail">
                    <span data-count={number(rows)} style={{ height: (100 * rows) / maximum + '%' }} />
                  </span>
                  <span className="wb-month-label">{monthLabel(m.month).slice(0, 3)}</span>
                </a>
              )
            })}
          </div>
          <div className="wb-between wb-month-key">
            <div>
              <strong>{monthLabel(current.month)}</strong> · {number(current.files[table].rows)} rows
            </div>
            <span>
              {prior ? delta(change(table)) + ' from ' + monthLabel(prior.month) : 'First published month'}
            </span>
          </div>
          <div className="wb-between">
            <h3>Encounter types</h3>
            <div className="wb-meta">
              {keysOf(visitLabels).map((k) => (
                <span key={k}>
                  {visitLabels[k]} <strong>{number(current.visits[k])}</strong>
                </span>
              ))}
            </div>
          </div>
          <p className="wb-caption">
            This demonstration feed is separate from the approved training snapshots. The figures describe the
            selected month.
          </p>
        </div>
      </Panel>
      <div className="wb-columns wb-month-checks">
        <Panel
          title="Data quality"
          icon={ListChecks}
          aside={
            <Badge tone={quality ? 'warn' : 'good'}>
              {quality ? quality + ' to investigate' : 'Within limits'}
            </Badge>
          }
        >
          <div className="wb-pad wb-stack">
            <p>Investigate when more than {percent(limits.quality)} of applicable rows fail a check.</p>
            {keysOf(checkLabels).map((k) => {
              const { rows, count } = current.checks[k],
                rate = count / rows
              return (
                <div className="wb-month-line" key={k}>
                  <span>
                    {checkLabels[k]}
                    <small>
                      {number(count)} of {number(rows)} rows
                    </small>
                  </span>
                  <Badge tone={rate > limits.quality ? 'warn' : 'neutral'}>
                    {percent(rate)} {rate > limits.quality ? '· Investigate' : ''}
                  </Badge>
                </div>
              )
            })}
            <p className="wb-caption">
              The synthetic publisher seeds one missing facility, one duplicate lab row, one final lab without
              a result and one negative value each month. Pending labs may have no result.
            </p>
          </div>
        </Panel>
        <Panel
          title="Input drift"
          icon={Activity}
          aside={
            <Badge tone={warning ? 'warn' : 'good'}>{warning ? warning + ' to review' : 'Stable'}</Badge>
          }
        >
          <div className="wb-pad wb-stack">
            <p>
              Population stability index against {monthLabel(report.reference)}. Watch at {limits.watch} and
              flag drift at {limits.drift}.
            </p>
            <div className="wb-month-signals">
              {signals.map((key) => {
                const psi = current.psi[key],
                  status = signalState(psi, limits)
                return (
                  <div className="wb-month-line" key={key}>
                    <span>{signalLabels[key]}</span>
                    <strong>{psi.toFixed(4)}</strong>
                    <Badge tone={status === 'Drift' ? 'bad' : status === 'Watch' ? 'warn' : 'neutral'}>
                      {status}
                    </Badge>
                  </div>
                )
              })}
            </div>
            <p className="wb-caption">
              A distribution change is a reason to inspect inputs. It does not measure model performance.
            </p>
          </div>
        </Panel>
      </div>
      <Panel
        title={'Feed files · ' + monthLabel(current.month)}
        icon={Database}
        aside={<Badge>{keysOf(tableLabels).length} files</Badge>}
      >
        <div className="wb-pad wb-stack">
          <p>
            Each file has a publisher-recorded generation and SHA-256. Volume changes above{' '}
            {percent(limits.volume)} in either direction warrant a review.
          </p>
          {keysOf(tableLabels).map((key) => {
            const file = current.files[key],
              shift = change(key)
            return (
              <details key={key}>
                <summary>
                  <span className="wb-month-file">
                    <span>{tableLabels[key]}</span>
                    <span>{number(file.rows)} rows</span>
                    <Badge tone={shift !== null && Math.abs(shift) > limits.volume ? 'warn' : 'neutral'}>
                      {delta(shift)}
                      {shift !== null && Math.abs(shift) > limits.volume ? ' · Review' : ''}
                    </Badge>
                  </span>
                </summary>
                <Facts
                  rows={[
                    [
                      'GCS object',
                      <Value label={key + ' file URI'} value={fileUri(registration, current, key)} />,
                    ],
                    ['Generation', <Value label={key + ' generation'} value={file.generation} />],
                    ['SHA-256', <Value label={key + ' digest'} value={file.sha256} />],
                    ['Size', number(file.size) + ' bytes'],
                  ]}
                />
              </details>
            )
          })}
          <details>
            <summary>How the monthly tables join</summary>
            <p>
              Join encounters to the roster by month and patient_id. Link diagnoses, labs and medication
              orders by patient_id and encounter_id within the month. Patients can skip months and visits can
              have no linked details.
            </p>
          </details>
        </div>
      </Panel>
      <Panel title="Report provenance" aside={<Badge tone="good">Report verified</Badge>}>
        <div className="wb-pad wb-stack">
          <Facts
            rows={[
              ['Data project', <Value label="GCP data project" value={registration.dataProject} />],
              ['Report URI', <Value label="monthly report URI" value={registration.uri} />],
              ['Report SHA-256', <Value label="monthly report digest" value={registration.sha256} />],
            ]}
          />
          <p className="wb-caption">
            The API checked the report generation and digest. File references come from this report. The
            export covers all months and excludes individual records.
          </p>
          <Export
            scope={registration}
            type="monthly-report"
            id={registration.id}
            value={{ registration, report, revision: registration.sha256 }}
          />
        </div>
      </Panel>
    </>
  )
}

function LoadMonthly({ registration }: { registration: MonthlyRef }) {
  const [report, setReport] = useState<MonthlyReport>()
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  const { model, environment, id, sha256 } = registration
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    setReport(undefined)
    void request<MonthlyReport>(
      'monthly-report',
      { model, environment, id, sha256 },
      AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
    )
      .then((result) => {
        if (!controller.signal.aborted) setReport(result)
      })
      .catch((err) => {
        if (!controller.signal.aborted)
          setError(err instanceof Error ? err.message : 'Unable to read the aggregate report.')
      })
    return () => controller.abort()
  }, [model, environment, id, sha256, attempt])
  if (error)
    return (
      <Notice tone="bad">
        {error}{' '}
        <Button small icon={RefreshCw} onClick={() => retry((n) => n + 1)}>
          Retry report
        </Button>
      </Notice>
    )
  if (!report) return <p role="status">Verifying the monthly report in Cloud Storage…</p>
  return <DeliveryReport registration={registration} report={report} />
}

export function MonthlyFeeds() {
  const { state, route, scope } = useBoard()
  const all = (state.monthlyReports ?? []).filter((r) => inScope(r, scope))
  const reports = all.filter(
    (r, i) => all.findIndex((v) => v.id === r.id && v.uri === r.uri && v.sha256 === r.sha256) === i,
  )
  const ref = route.id ? reports.find((r) => r.id === route.id) : reports[0]
  if (!ref)
    return (
      <Empty
        title="Monthly report unavailable"
        message="Choose a model and environment with an approved monthly report. Report access is separate from a training snapshot."
      />
    )
  return (
    <>
      {reports.length > 1 && (
        <select
          aria-label="Monthly report"
          value={reports.indexOf(ref)}
          onChange={(e) => {
            const { model, environment, id } = reports[Number(e.target.value)]
            go('source', { model, environment, filter: 'monthly', id })
          }}
        >
          {reports.map((r, i) => (
            <option key={r.model + '/' + r.environment + '/' + r.id} value={i}>
              {r.id} · {state.models.find((m) => m.id === r.model)?.name ?? r.model} ·{' '}
              {labelFor(state, r.environment)}
            </option>
          ))}
        </select>
      )}
      <LoadMonthly key={JSON.stringify(ref)} registration={ref} />
    </>
  )
}
