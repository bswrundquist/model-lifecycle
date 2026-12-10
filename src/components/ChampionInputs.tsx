import { useEffect, useState } from 'react'
import { Radar } from 'lucide-react'
import type { Project, Database } from '../domain/types'
import { monitoringUrl, prodMonitoring, type FeedMonitoring } from '../domain/sourceData'
import { modelInputStatus, monitoredModel } from '../domain/modelMonitoring'

const tone = { stable: 'green', watch: 'amber', drift: 'red' } as const
const label = { stable: 'Stable', watch: 'Watch', drift: 'Drift' } as const
const monthName = (month: string) =>
  new Date(month + '-01T00:00:00Z').toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })

/** The champion's input features in the Prod feeds, compared with the reference month. */
export function ChampionInputs({ db, project }: { db: Database; project: Project }) {
  const [feeds, setFeeds] = useState<FeedMonitoring | null>()
  useEffect(() => {
    let live = true
    void prodMonitoring().then((value) => { if (live) setFeeds(value ?? null) })
    return () => { live = false }
  }, [])
  const report = feeds?.modelInputs
  const model = report ? monitoredModel(db, project) : undefined
  if (!report) return null
  if (!model) {
    const feedStatus = feeds.summary.status
    const summaryTone = feedStatus === 'investigate' ? 'amber' : tone[feedStatus]
    const summaryLabel = feedStatus === 'investigate' ? 'Investigate' : label[feedStatus]
    return (
      <section className="card table-card champion-inputs" aria-labelledby="prod-feed-monitoring-heading">
        <div className="card-heading">
          <div>
            <h2 id="prod-feed-monitoring-heading">
              <Radar size={18} /> Prod feed monitoring
            </h2>
            <p>
              Prod encounter feeds are tracked through {monthName(feeds.summary.month)}. Once this project selects a
              champion, its specific input features will be monitored here automatically.
            </p>
          </div>
          <a className="inline-link" href={monitoringUrl(project.id)}>
            View feed monitoring
          </a>
        </div>
        <div className={'monitoring-summary ' + summaryTone} role="status">
          <span className={'badge ' + summaryTone}>{summaryLabel}</span>
          <span>
            {feedStatus === 'stable'
              ? 'Prod source feeds, row volumes, and quality checks are within tolerance.'
              : 'Review Prod feed monitoring for drift, volume, or data-quality findings.'}
          </span>
        </div>
      </section>
    )
  }
  const { rows, status, stale } = modelInputStatus(report, model.features, feeds.summary.month)
  if (!rows.length) return null
  const latest = report.summary.month
  const flagged = rows.filter((f) => f.values.at(-1)!.status !== 'stable')
  return (
    <section className="card table-card champion-inputs" aria-labelledby="champion-inputs-heading">
      <div className="card-heading">
        <div>
          <h2 id="champion-inputs-heading">
            <Radar size={18} /> Champion inputs in Prod
          </h2>
          <p>
            {model.serving ? (
              <>
                Serving model <strong>{model.label}</strong>, the Prod retrain of {model.championName} (r{model.revision})
              </>
            ) : (
              <>
                Dev champion <strong>{model.label}</strong>
              </>
            )}{' '}
            · its {rows.length} input features rebuilt from
            the Prod feeds as of {monthName(latest)}, compared with {monthName(report.reference)}. Scores and realized outcomes
            need logged predictions, which are not collected yet.
          </p>
        </div>
        <a className="inline-link" href={monitoringUrl(project.id)}>
          View feed monitoring
        </a>
      </div>
      <div className={'monitoring-summary ' + tone[status]} role="status">
        <span className={'badge ' + tone[status]}>{label[status]}</span>
        <span>
          {status === 'stable'
            ? 'Every input is within its reference distribution.'
            : flagged.map((f) => f.label + ' ' + label[f.values.at(-1)!.status].toLowerCase()).join(', ') +
              '. Check whether the population changed before trusting the model’s scores.'}
        </span>
      </div>
      {stale && (
        <p className="callout champion-inputs-note" role="note">
          Not checked for {monthName(feeds.summary.month)}: its {feeds.historyDays ?? 90}-day history has a missing month. The figures below are
          from {monthName(latest)}, the latest month that could be rebuilt.
        </p>
      )}
      <table className="monitoring-grid">
        <thead>
          <tr>
            <th scope="col">Feature</th>
            <th scope="col">Mean<small>{monthName(report.reference)}</small></th>
            <th scope="col">Mean<small>{monthName(latest)}</small></th>
            <th scope="col">PSI<small>{monthName(latest)}</small></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((f) => {
            const first = f.values.find((v) => v.month === report.reference) ?? f.values[0]
            const last = f.values.at(-1)!
            return (
              <tr key={f.key}>
                <th scope="row">
                  {f.label}
                  <small>
                    <code>{f.key}</code>
                  </small>
                </th>
                <td>{first.mean.toFixed(2)}</td>
                <td>{last.mean.toFixed(2)}</td>
                <td className={'psi ' + last.status} title={label[last.status]}>
                  {last.psi.toFixed(3)}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </section>
  )
}
