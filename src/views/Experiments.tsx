import { LiveExplorations } from './LiveExplorations'
import { familyLabel } from '../domain/pipelines'
import { lazy, Suspense, useState } from 'react'
import {
  Archive,
  ArrowDownToLine,
  Check,
  ChevronRight,
  FlaskConical,
  Clock3,
  GitCompareArrows,
  Play,
  RotateCcw,
  Square,
  Star,
} from 'lucide-react'
import { useWorkspace } from '../components/workspace'
import {
  Badge,
  Button,
  Checkbox,
  dsName,
  duration,
  Empty,
  ErrorBox,
  Field,
  fmtDate,
  fmtTime,
  KeyValues,
  Meter,
  metricScore,
  Note,
  PageTitle,
  progress,
  SearchBox,
  spaceName,
  splitName,
  Tabs,
  TextLink,
  useAction,
} from '../components/ui'
import { HeldOutEvaluation } from './Challengers'
import { activePolicy, byId, trialsOf, type Experiment } from '../domain/types'
import { cancelExperiment, eligibility, eligibleTrials, validationMetric } from '../domain/engine'
import { transaction } from '../domain/store'
import { editableReport, ingest } from '../domain/imports'
const OptimizationChart = lazy(() =>
  import('../components/charts').then((module) => ({ default: module.OptimizationChart })),
)

function ExperimentsTable({ items }: { items: Experiment[] }) {
  const { db, show } = useWorkspace()
  if (!items.length)
    return (
      <Empty title="No experiments found" message="Adjust the filters to find earlier training runs." />
    )
  return (
    <div className="table-scroll">
      <table className="experiment-table">
        <thead>
          <tr>
            <th>Experiment name</th>
            <th>Status</th>
            <th>Trials</th>
            <th>Best validation</th>
            <th>Source</th>
            <th>
              <span className="sr-only">Details</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((e) => {
            const stats = progress(db, e),
              top = eligibleTrials(db, e)[0],
              metric = byId(db.policies, e.policyId)
            return (
              <tr key={e.id}>
                <td>
                  <div className="row-identity">
                    <span className="mini-icon">
                      <FlaskConical size={16} />
                    </span>
                    <div>
                      <button
                        className="table-title"
                        onClick={() => show({ type: 'experiment', id: e.id })}
                      >
                        {e.name}
                      </button>
                      <small>
                        {familyLabel(e.family)}
                        <span className="mid-dot">·</span>
                        {fmtDate(e.createdAt)}
                      </small>
                    </div>
                  </div>
                </td>
                <td>
                  <Badge value={e.archived ? 'Archived' : e.state} />
                </td>
                <td>
                  <span className="tabular">
                    {stats.done}
                    <span className="muted"> / {stats.total}</span>
                  </span>
                  {e.state === 'running' && <Meter value={stats.percent} label={e.name + ' progress'} />}
                </td>
                <td>
                  <span className="mono">
                    {top ? metricScore(validationMetric(db, e, top)!.value, metric.metric) : '—'}
                  </span>
                </td>
                <td className="nowrap muted">{e.source}</td>
                <td>
                  <button
                    className="row-open"
                    aria-label={'Open ' + e.name}
                    onClick={() => show({ type: 'experiment', id: e.id })}
                  >
                    <ChevronRight size={16} />
                  </button>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

export function ExperimentPage() {
  const { db, p, go } = useWorkspace(),
    [q, setQ] = useState(''),
    [state, setState] = useState('All statuses'),
    [archived, setArchived] = useState(false)
  const items = db.experiments
    .filter(
      (e) =>
        e.projectId === p.id &&
        (archived || !e.archived) &&
        (state === 'All statuses' || e.state === state) &&
        e.name.toLowerCase().includes(q.toLowerCase()),
    )
    .sort((a, b) => b.createdAt - a.createdAt)
  return (
    <>
      <PageTitle
        title={db.mode === 'live' ? 'Explorations' : 'Experiments'}
        subtitle={
          db.mode === 'live'
            ? 'Compare multiple Vertex AI training recipes or sampled configurations on the same validation split, then nominate one candidate for held-out evaluation.'
            : 'An experiment tries several training settings. Compare validation scores to choose one candidate for the final evaluation.'
        }
      >
        {db.mode === 'live' && <Button onClick={() => go('training')}>Train models</Button>}
      </PageTitle>
      {db.mode === 'live' && <LiveExplorations key={p.id} />}
      {(db.mode === 'demo' || db.experiments.some((e) => e.projectId === p.id)) && (
        <section className="card table-card">
          <div className="toolbar">
            <SearchBox value={q} set={setQ} placeholder="Search experiments…" />
            <select
              aria-label="Filter by experiment status"
              value={state}
              onChange={(e) => setState(e.target.value)}
            >
              {['All statuses', 'queued', 'running', 'completed', 'cancelled'].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
            <Checkbox checked={archived} onChange={setArchived}>
              Show Archived
            </Checkbox>
          </div>
          <ExperimentsTable items={items} />
        </section>
      )}
    </>
  )
}

export function ImportResults({ runKey }: { runKey: string }) {
  const { db, p, replace, notify } = useWorkspace()
  const [json, setJson] = useState(() =>
    JSON.stringify(editableReport(db, p, 'Finalized result', runKey), null, 2),
  )
  const a = useAction()
  async function update() {
    const payload = JSON.parse(json)
    if (payload?.external_experiment_id !== runKey)
      throw Error(
        'Keep the external ID of this historical experiment. Submit new candidates from Models.',
      )
    const e = await transaction((draft) => ingest(draft, p.id, payload))
    notify('Historical report updated.')
    replace({ type: 'experiment', id: e.id })
  }
  return (
    <div className="stack">
      <Field
        label="Historical result payload (JSON)"
        help="Complete the provenance of this existing run using its original trial and artifact references."
      >
        <textarea
          spellCheck={false}
          className="code-editor"
          rows={17}
          value={json}
          onChange={(e) => setJson(e.target.value)}
        />
      </Field>
      <ErrorBox text={a.error} />
      <div className="form-footer">
        <Button variant="primary" disabled={a.busy} onClick={() => a.run(update)}>
          Update report
        </Button>
      </div>
    </div>
  )
}
export function EvaluationSection({ experiment: e }: { experiment: Experiment }) {
  const { db } = useWorkspace()
  if (!e.winnerId)
    return (
      <Empty
        title={e.finalized ? 'No eligible winner' : 'Waiting for the experiment winner'}
        message={
          e.finalized
            ? 'Inspect trial eligibility and report any missing artifact or validation provenance.'
            : 'Held-out scoring begins once eligible finalized validation results are ranked.'
        }
      />
    )
  return <HeldOutEvaluation model={byId(db.models, e.winnerId)} />
}
function TrialsTable({ experiment: e }: { experiment: Experiment }) {
  const { db, show } = useWorkspace(),
    [q, setQ] = useState(''),
    [status, setStatus] = useState('All states'),
    [sort, setSort] = useState('Trial number'),
    [selected, setSelected] = useState<string[]>([])
  const pol = byId(db.policies, e.policyId)
  const all = trialsOf(db, e.id).filter(
    (t) =>
      (status === 'All states' || t.state === status) &&
      (
        'trial ' +
        t.number +
        ' ' +
        JSON.stringify(t.params) +
        ' ' +
        (t.modelId || '') +
        ' ' +
        (t.externalId || '')
      )
        .toLowerCase()
        .includes(q.toLowerCase()),
  )
  const ranks = new Map(eligibleTrials(db, e).map((t, i) => [t.id, i]))
  all.sort((a, b) =>
    sort === 'Best validation'
      ? (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity) || a.number - b.number
      : sort === 'Longest duration'
        ? b.duration - a.duration
        : a.number - b.number,
  )
  return (
    <div className="stack">
      <div className="between">
        <h3>Trial leaderboard</h3>
        <Button
          small
          icon={GitCompareArrows}
          disabled={selected.length < 2}
          onClick={() => show({ type: 'compare', ids: selected })}
        >
          Compare ({selected.length}/4)
        </Button>
      </div>
      <div className="filter-row">
        <SearchBox placeholder="Search trials or parameters…" value={q} set={setQ} />
        <select aria-label="Trial state" value={status} onChange={(e) => setStatus(e.target.value)}>
          {['All states', 'completed', 'running', 'queued', 'pruned', 'failed', 'cancelled'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
        <select aria-label="Sort trials" value={sort} onChange={(e) => setSort(e.target.value)}>
          {['Trial number', 'Best validation', 'Longest duration'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </div>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th aria-label="Select models" />
              <th>Trial</th>
              <th>State</th>
              <th>Validation {pol.label}</th>
              <th>Duration</th>
              <th>Parameters</th>
              <th>Artifact</th>
            </tr>
          </thead>
          <tbody>
            {all.map((t) => {
              const met = validationMetric(db, e, t),
                issue = eligibility(db, e, t)
              return (
                <tr key={t.id}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={'Select trial ' + t.number + ' for comparison'}
                      disabled={!t.modelId || (!selected.includes(t.modelId) && selected.length === 4)}
                      checked={!!t.modelId && selected.includes(t.modelId)}
                      onChange={(ev) =>
                        setSelected(
                          ev.target.checked
                            ? [...selected, t.modelId!]
                            : selected.filter((id) => id !== t.modelId),
                        )
                      }
                    />
                  </td>
                  <td>
                    <button
                      className="table-title nowrap"
                      onClick={() => show({ type: 'trial', id: t.id })}
                    >
                      Trial {String(t.number).padStart(2, '0')}
                    </button>
                    <small>{familyLabel(e.family)}</small>
                    {e.winnerId && t.modelId === e.winnerId && <Badge value="Experiment Winner" />}
                  </td>
                  <td>
                    <Badge value={t.state} />
                  </td>
                  <td className="mono">
                    {met ? metricScore(met.value, pol.metric) : '—'}
                    {t.state === 'completed' && issue && <small className="warning">Ineligible</small>}
                  </td>
                  <td>{duration(t.duration)}</td>
                  <td>
                    <span className="param-cell" title={JSON.stringify(t.params)}>
                      {Object.entries(t.params)
                        .slice(0, 2)
                        .map(([k, v]) => k + '=' + v)
                        .join(', ')}
                    </span>
                  </td>
                  <td>
                    {t.modelId ? (
                      <TextLink onClick={() => show({ type: 'model', id: t.modelId! })}>
                        Registered
                      </TextLink>
                    ) : (
                      'None'
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {!all.length && <Empty title="No matching trials" />}
    </div>
  )
}
export function ExperimentDetail({ id }: { id: string }) {
  const { db, show, notify } = useWorkspace(),
    e = byId(db.experiments, id),
    [tab, setTab] = useState('Trials'),
    a = useAction()
  const prog = progress(db, e),
    policy = byId(db.policies, e.policyId),
    decision = db.decisions.find((d) => d.experimentId === e.id),
    winner = e.winnerId ? byId(db.models, e.winnerId) : undefined
  const blocked = db.jobs.some(
    (j) =>
      [e.winnerId, byId(db.projects, e.projectId).championId].includes(j.modelId) &&
      j.evaluationId === activePolicy(db, byId(db.projects, e.projectId)).evaluationId &&
      ['failed', 'blocked'].includes(j.state),
  )
  const comparisonLabel =
    decision?.outcome ?? (blocked ? 'Awaiting comparable results' : 'Evaluating challenger')
  return (
    <div className="stack">
      <div className="between wrap">
        <div className="actions wrap">
          <Badge value={e.state} />
          <span className="pill slate">{e.source}</span>
          {e.archived && <Badge value="Archived" />}
        </div>
        <div className="actions wrap">
          {!e.finalized && e.source === 'Launched here' && (
            <Button
              small
              icon={Square}
              onClick={() =>
                a.run(async () => {
                  await transaction((d) => cancelExperiment(d, byId(d.experiments, id)))
                  notify('Experiment cancelled.')
                })
              }
            >
              Cancel Experiment
            </Button>
          )}
          {e.externalId && (
            <Button
              small
              icon={ArrowDownToLine}
              onClick={() => show({ type: 'import', key: e.externalId! })}
            >
              {!e.finalized ? 'Send Finalized Report' : 'Update Report'}
            </Button>
          )}
          <Button
            small
            icon={e.archived ? RotateCcw : Archive}
            onClick={() =>
              a.run(async () => {
                await transaction((d) => {
                  byId(d.experiments, id).archived = !e.archived
                })
                notify(e.archived ? 'Experiment restored.' : 'Experiment archived.')
              })
            }
          >
            {e.archived ? 'Restore' : 'Archive'}
          </Button>
        </div>
      </div>
      <ErrorBox text={a.error} />
      {e.description && <p className="muted">{e.description}</p>}
      <div className="stat-strip">
        <div>
          <span>Trials finished</span>
          <strong>
            {prog.done} <em>/ {prog.total}</em>
          </strong>
          <Meter value={prog.percent} label="Experiment completion" />
        </div>
        <div>
          <span>Completed trials</span>
          <strong>{prog.completed}</strong>
        </div>
        <div>
          <span>Elapsed time</span>
          <strong>{duration(((e.finishedAt ?? Date.now()) - e.createdAt) / 1000)}</strong>
        </div>
      </div>
      {winner ? (
        <div className="winner-banner">
          <Star size={21} />
          <div>
            <small>Experiment Winner</small>
            <TextLink onClick={() => show({ type: 'model', id: winner.id })}>{winner.name}</TextLink>
          </div>
          <button onClick={() => setTab('Held-out Evaluation')} className="bare">
            <Badge value={comparisonLabel} />
          </button>
        </div>
      ) : e.finalized && e.state === 'completed' ? (
        <Note>
          No eligible winner. Inspect completed trials for missing or mismatched validation context and
          artifacts.
        </Note>
      ) : null}
      <Tabs
        items={['Trials', 'Held-out Evaluation', 'Lineage', 'Activity']}
        value={tab}
        onChange={setTab}
      />
      {tab === 'Trials' ? (
        <>
          <section className="inset chart-inset">
            <div className="section-title">
              <h3>Optimization progress</h3>
              <small>
                {policy.direction} {policy.label}
              </small>
            </div>
            {db.trials.some(t=>t.experimentId===e.id && t.metrics.length) && <Suspense fallback={<p>Loading tuning chart…</p>}><OptimizationChart experiment={e}/></Suspense>}
            <div className="legend">
              <span>
                <i />
                Best so far
              </span>
              <span>
                <i className="legend-dot" />
                Completed validation score
              </span>
            </div>
          </section>
          <TrialsTable experiment={e} />
        </>
      ) : tab === 'Held-out Evaluation' ? (
        <EvaluationSection experiment={e} />
      ) : tab === 'Lineage' ? (
        <>
          <KeyValues
            rows={[
              ['Experiment ID', e.id],
              [
                'Dataset snapshot',
                db.datasets.some((d) => d.id === e.context.datasetId) ? (
                  <TextLink onClick={() => show({ type: 'dataset', id: e.context.datasetId })}>
                    {dsName(db, e.context.datasetId)}
                  </TextLink>
                ) : (
                  e.context.datasetId || 'Unreported'
                ),
              ],
              [
                'Split assignment',
                db.assignments.some((s) => s.id === e.context.assignmentId) ? (
                  <TextLink onClick={() => show({ type: 'assignment', id: e.context.assignmentId })}>
                    {splitName(db, e.context.assignmentId)}
                  </TextLink>
                ) : (
                  e.context.assignmentId || 'Unreported'
                ),
              ],
              ['Validation scoring', e.context.scoringId || 'Unreported'],
              [
                'Search space',
                e.searchSpaceId ? (
                  <TextLink onClick={() => show({ type: 'space', id: e.searchSpaceId })}>
                    {spaceName(db, e.searchSpaceId)}
                  </TextLink>
                ) : (
                  'Unreported'
                ),
              ],
              ['Frozen policy', 'v' + policy.version + ' · ' + policy.direction + ' ' + policy.label],
              ['Template', e.template],
              ['External experiment ID', e.externalId || '—'],
              ['Pipeline reference (demo)', e.pipelineRef || 'Unreported'],
              ['Started', fmtDate(e.createdAt, true) + ' · ' + fmtTime(e.createdAt)],
              [
                'Clone source',
                e.sourceId ? (
                  <TextLink onClick={() => show({ type: 'experiment', id: e.sourceId! })}>
                    {byId(db.experiments, e.sourceId).name}
                  </TextLink>
                ) : (
                  'Original experiment'
                ),
              ],
            ]}
          />
          <details>
            <summary>Pipeline configuration</summary>
            <pre>
              {JSON.stringify(
                {
                  pipeline: e.pipelineRef,
                  template: e.template,
                  arguments: e.pipelineArgs,
                  stages: ['Load snapshot', 'Load saved split', 'Train trials', 'Register artifacts'],
                  state: e.state,
                },
                null,
                2,
              )}
            </pre>
          </details>
        </>
      ) : (
        <div className="event-list">
          {decision && (
            <div>
              <Check size={15} />
              <span>
                <strong>{decision.outcome}</strong>
                <p>{decision.reason}</p>
              </span>
              <small>{fmtTime(decision.at)}</small>
            </div>
          )}
          {winner && (
            <div>
              <Star size={15} />
              <span>Experiment winner selected · {winner.name}</span>
            </div>
          )}
          {trialsOf(db, e.id)
            .filter((t) => t.state !== 'queued')
            .sort((x, y) => (y.finishedAt ?? y.startedAt ?? 0) - (x.finishedAt ?? x.startedAt ?? 0))
            .map((t) => (
              <div key={t.id}>
                <Clock3 size={15} />
                <span>
                  <strong>
                    Trial {t.number} · {t.state}
                  </strong>
                  <p>{t.log}</p>
                </span>
                <small>{fmtTime(t.finishedAt ?? t.startedAt ?? e.createdAt)}</small>
              </div>
            ))}
          <div>
            <Play size={15} />
            <span>{e.source} · experiment registered</span>
            <small>{fmtTime(e.createdAt)}</small>
          </div>
        </div>
      )}
    </div>
  )
}
