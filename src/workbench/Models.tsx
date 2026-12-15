import { useState } from 'react'
import { Boxes, Crown } from 'lucide-react'
import { Empty, PageTitle, SearchBox } from '../components/ui'
import { useBoard } from './context'
import { current, inScope, labelFor, metricName, runLink, scoreFor } from './lifecycle'
import { href } from './navigation'
import { StartLink } from './Portfolio'
import { Badge, date, metric, Panel, readable, short, Value } from './primitives'

const tabs = [
  [undefined, 'All saved versions'],
  ['champions', 'Champions'],
  ['verification', 'Model verification'],
  ['decisions', 'Decision history'],
] as const

export function Models() {
  const { state, route, scope } = useBoard()
  const [query, search] = useState('')
  const [filter, title] = tabs.find(([id]) => id === route.filter) ?? tabs[0]
  const verification = filter === 'verification'
  const decisions = filter === 'decisions'
  const runs = state.runs.filter(
    (r) =>
      inScope(r, scope) &&
      (verification
        ? r.execution === 'succeeded' || !!r.receipt
        : decisions
          ? r.decision || r.accepted || r.approvals.length
          : filter === 'champions'
            ? current(state, r)
            : r.receipt && r.ingestion === 'verified') &&
      [
        r.model,
        r.id,
        r.resolved.model.name,
        r.receipt?.selectedModel.id,
        r.receipt?.selectedModel.family,
        r.resolved.dataset.id,
      ]
        .join(' ')
        .toLowerCase()
        .includes(query.toLowerCase().trim()),
  )
  return (
    <>
      <PageTitle
        title="Models"
        subtitle="Inspect fitted versions, their verification status and the decisions behind each champion."
      >
        <StartLink scope={scope} />
      </PageTitle>
      <nav aria-label="Model sections" className="wb-sections">
        {tabs.map(([id, name]) => (
          <a
            key={name}
            aria-current={filter === id ? 'page' : undefined}
            href={href('models', { ...scope, filter: id })}
          >
            {name}
          </a>
        ))}
      </nav>
      <Panel
        title={
          <>
            {title} <span className="wb-count">{runs.length}</span>
          </>
        }
        aside={<SearchBox placeholder="Search versions or runs" value={query} set={search} />}
      >
        {runs.length ? (
          <div className="wb-table">
            <table className="wb-data-table">
              <thead>
                <tr>
                  <th>Model &amp; version</th>
                  <th>Environment</th>
                  <th>{verification ? 'Archive' : 'Primary score'}</th>
                  <th>{verification ? 'Model card' : decisions ? 'Decision' : 'Status'}</th>
                  <th>{decisions ? 'Decision evidence' : 'Training run'}</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => {
                  const selected = r.receipt?.selectedModel
                  const score = scoreFor(r)
                  const rule = r.decision?.policy ?? r.resolved.binding.policy
                  return (
                    <tr key={r.id}>
                      <td>
                        <a href={href('run', runLink(r))}>{r.resolved.model.name}</a>
                        {selected && (
                          <>
                            <small>{selected.family}</small>
                            <Value label="model version" value={selected.id} display={short(selected.id)} />
                          </>
                        )}
                      </td>
                      <td data-column="Environment">{labelFor(state, r.environment)}</td>
                      <td data-column={verification ? "Archive" : "Primary score"}>
                        {verification ? (
                          readable(r.ingestion)
                        ) : (
                          <>
                            {score == null ? (
                              'Unreported'
                            ) : (
                              <Value label="model score" value={score} display={metric(score)} />
                            )}
                            <small>{metricName(rule.metric)}</small>
                          </>
                        )}
                      </td>
                      <td data-column={verification ? "Model card" : decisions ? "Decision" : "Status"}>
                        {verification ? (
                          readable(r.card)
                        ) : (
                          <>
                            {current(state, r) ? (
                              <Badge tone="good" icon={Crown}>
                                Champion
                              </Badge>
                            ) : r.accepted ? (
                              <Badge>Former champion</Badge>
                            ) : (
                              <Badge>{readable(r.evaluation)}</Badge>
                            )}
                            {r.accepted && (
                              <small>
                                Revision {r.accepted.revision} · {date(r.accepted.at)}
                              </small>
                            )}
                            {decisions &&
                              r.approvals.map((a) => (
                                <small key={a.at + a.gate}>
                                  {readable(a.gate)} {a.approved ? 'approved' : 'rejected'} · {a.actor} ·{' '}
                                  {date(a.at)}
                                </small>
                              ))}
                            {decisions &&
                              r.decision?.reasons.map((reason) => <small key={reason}>{reason}</small>)}
                          </>
                        )}
                      </td>
                      <td data-column={decisions ? "Decision evidence" : "Training run"}>
                        <a href={href('run', runLink(r))}>{short(r.id)}</a>
                        <small>{date(r.createdAt)}</small>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty
            icon={Boxes}
            title={query ? 'No matching versions' : 'No records in this view'}
            message={
              query
                ? 'Try another model, dataset or run ID.'
                : decisions
                  ? 'Recorded comparisons, approvals and champion changes appear here.'
                  : verification
                    ? 'Completed training jobs appear here, including those waiting for their artifacts.'
                    : filter === 'champions'
                      ? 'No champion has been accepted in this selection.'
                      : 'Verified fitted models appear here after training. Model definitions are in Portfolio.'
            }
          >
            <a className="btn secondary" href={href('runs', scope)}>
              View runs
            </a>
            <a className="btn secondary" href={href('data', scope)}>
              View datasets
            </a>
          </Empty>
        )}
      </Panel>
    </>
  )
}
