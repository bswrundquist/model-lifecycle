import { comparableScores, comparisonResult } from '../domain/comparison'
import { familyLabel } from '../domain/pipelines'
import { evidenceLabel } from '../domain/evidence'
import './comparison.css'
import { DecisionPopulation } from '../components/DecisionPopulation'
import { ModelCheck } from '../components/ModelCheck'
import { ModelNavigation } from '../components/ModelNavigation'
import { strategyName } from '../domain/published'
import { useState, type ReactNode } from 'react'
import {
  Archive,
  Box,
  ChevronLeft,
  ChevronRight,
  Copy,
  Crown,
  Download,
  FileCode2,
  GitCompareArrows,
  RotateCcw,
} from 'lucide-react'
import { useWorkspace } from '../components/workspace'
import {
  ArtifactPath,
  Badge,
  Button,
  Checkbox,
  dsName,
  duration,
  Empty,
  ErrorBox,
  evName,
  Field,
  fmtDate,
  fmtTime,
  KeyValues,
  metricScore,
  selectionScore,
  modelName,
  Note,
  PageTitle,
  SearchBox,
  spaceName,
  splitName,
  Tabs,
  TextLink,
  useAction,
  downloadJson,
  useCopy,
} from '../components/ui'
import {
  activePolicy,
  byId,
  selectedBy,
  sameContext,
  type Database,
  type Model,
  type Trial,
  type Project,
} from '../domain/types'
import {
  applyThreshold,
  archiveModel,
  eligibility,
  exportHandoff,
  matchingJob,
  validationMetric,
} from '../domain/engine'
import { transaction } from '../domain/store'

function badgesFor(db: Database, p: Project, m: Model) {
  const tags: string[] = []
  if (p.championId === m.id) tags.push('Current Champion')
  else if (selectedBy(db, m.id)) tags.push('Previous Champion')
  if (m.pipelineVersion && !tags.length) tags.push('Challenger')
  else if (db.experiments.find((e) => e.id === m.experimentId)?.winnerId === m.id)
    tags.push('Experiment Winner')
  if (m.archived) tags.push('Archived')
  return tags
}
export function ModelsPage() {
  const { db, p, show } = useWorkspace(),
    [q, setQ] = useState(''),
    [status, setStatus] = useState('All models'),
    [archived, setArchived] = useState(false),
    [page, setPage] = useState(0),
    [ids, setIds] = useState<string[]>([])
  const items = db.models
    .filter(
      (m) =>
        m.projectId === p.id &&
        (archived || !m.archived) &&
        (m.name + ' ' + m.id + ' ' + m.artifacts.model_uri).toLowerCase().includes(q.toLowerCase()) &&
        (status === 'All models' || badgesFor(db, p, m).includes(status)),
    )
    .sort(
      (a, b) =>
        Number(b.id === p.championId) - Number(a.id === p.championId) || b.createdAt - a.createdAt,
    )
  const index = Math.min(page, Math.max(0, Math.ceil(items.length / 10) - 1))
  return (
    <>
      <PageTitle
        title="All saved versions"
        subtitle="Complete model registry for this project, including individual experiment trials and archived versions. Open any version to inspect its artifacts, lineage, and scores."
      >
        <Button
          icon={GitCompareArrows}
          disabled={ids.length < 2}
          onClick={() => show({ type: 'compare', ids })}
        >
          Compare models ({ids.length}/4)
        </Button>
      </PageTitle>
      <ModelNavigation />
      <section className="card table-card">
        <div className="toolbar">
          <SearchBox
            placeholder="Search model versions…"
            value={q}
            set={(v) => {
              setQ(v)
              setPage(0)
            }}
          />
          <select
            aria-label="Filter model designation"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value)
              setPage(0)
            }}
          >
            {[
              'All models',
              'Current Champion',
              'Previous Champion',
              'Challenger',
              'Experiment Winner',
            ].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          <Checkbox checked={archived} onChange={setArchived}>
            Show Archived
          </Checkbox>
        </div>
        {items.length ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th aria-label="Select for comparison" />
                  <th>Model version</th>
                  <th>Designation</th>
                  <th>Held-out score</th>
                  <th>Validation score</th>
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                {items.slice(index * 10, index * 10 + 10).map((m) => {
                  const e = db.experiments.find((row) => row.id === m.experimentId),
                    t = db.trials.find((row) => row.id === m.trialId),
                    metric = e && t && validationMetric(db, e, t),
                    d = db.decisions.find((row) => row.challengerId === m.id),
                    policy = d?.policy ?? activePolicy(db, p),
                    heldOut = d?.challengerScore ?? matchingJob(db, m.id, policy)?.score,
                    tags = badgesFor(db, p, m)
                  return (
                    <tr key={m.id}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={'Compare ' + m.name}
                          checked={ids.includes(m.id)}
                          disabled={!ids.includes(m.id) && ids.length === 4}
                          onChange={(e) =>
                            setIds(e.target.checked ? [...ids, m.id] : ids.filter((id) => id !== m.id))
                          }
                        />
                      </td>
                      <td>
                        <button
                          className="table-title"
                          onClick={() => show({ type: 'model', id: m.id })}
                        >
                          {m.name}
                        </button>
                        <small className="mono">{m.id}</small>
                      </td>
                      <td>
                        <div className="badges">
                          {tags.length ? (
                            tags.map((t) => <Badge key={t} value={t} />)
                          ) : (
                            <span className="muted">Registered</span>
                          )}
                        </div>
                      </td>
                      <td>
                        {heldOut !== undefined ? (
                          <span className="mono" title={String(heldOut)}>
                            {selectionScore(heldOut)} {policy.label}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        {metric && e
                          ? metricScore(metric.value, metric.metric) +
                            ' ' +
                            byId(db.policies, e.policyId).label
                          : '—'}
                      </td>
                      <td>{fmtDate(m.createdAt)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="No models match this view" />
        )}
        <div className="pagination">
          <span>
            {items.length ? index * 10 + 1 : 0}–{Math.min(index * 10 + 10, items.length)} of{' '}
            {items.length} model versions
          </span>
          <div className="actions">
            <Button small icon={ChevronLeft} disabled={!index} onClick={() => setPage(index - 1)}>
              Previous
            </Button>
            <Button small disabled={(index + 1) * 10 >= items.length} onClick={() => setPage(index + 1)}>
              Next
              <ChevronRight size={14} />
            </Button>
          </div>
        </div>
      </section>
    </>
  )
}
function Metrics({ trial, model }: { trial?: Trial; model?: Model }) {
  const { db, show } = useWorkspace(),
    jobs = model ? db.jobs.filter((j) => j.modelId === model.id && j.state === 'completed') : []
  return (
    <section>
      <h3>Logged metrics</h3>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Metric</th>
              <th>Value</th>
              <th>Partition</th>
              <th>Scoring context</th>
            </tr>
          </thead>
          <tbody>
            {trial?.metrics.map((m, i) => (
              <tr key={i}>
                <td>{m.metric}</td>
                <td className="mono">{metricScore(m.value, m.metric)}</td>
                <td>{m.partition}</td>
                <td>
                  {m.evaluationId ? evName(db, m.evaluationId) + ' · ' : ''}
                  {m.context.scoringId || 'Unreported'}
                  <small>
                    {m.context.datasetId || 'Unknown dataset'} /{' '}
                    {m.context.assignmentId || 'Unknown split'}
                  </small>
                </td>
              </tr>
            ))}
            {jobs.map((j) => (
              <tr key={j.id}>
                <td>{j.metric}</td>
                <td className="mono">{metricScore(j.score!, j.metric)}</td>
                <td>Held-out Evaluation</td>
                <td>
                  <TextLink onClick={() => show({ type: 'evaluationInfo', id: j.evaluationId })}>
                    {evName(db, j.evaluationId)}
                  </TextLink>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!trial?.metrics.length && !jobs.length && <p className="muted">No metrics have been reported.</p>}
    </section>
  )
}
export function TrialDetail({ id }: { id: string }) {
  const { db, show } = useWorkspace(),
    t = byId(db.trials, id),
    e = byId(db.experiments, t.experimentId),
    m = t.modelId ? byId(db.models, t.modelId) : undefined
  return (
    <div className="stack">
      <div className="actions wrap">
        <Badge value={t.state} />
        {e.winnerId && e.winnerId === t.modelId && <Badge value="Experiment Winner" />}
      </div>
      <KeyValues
        rows={[
          [
            'Experiment',
            <TextLink onClick={() => show({ type: 'experiment', id: e.id })}>{e.name}</TextLink>,
          ],
          [
            'Model version',
            m ? (
              <TextLink onClick={() => show({ type: 'model', id: m.id })}>{m.name}</TextLink>
            ) : (
              'No artifact registered'
            ),
          ],
          ['Family', e.family],
          ['Eligibility', eligibility(db, e, t) || 'Eligible for validation ranking'],
          ['Duration', duration(t.duration)],
          ['Trial ID', t.id],
          ['External trial ID', t.externalId ?? '—'],
          ['Started', t.startedAt ? new Date(t.startedAt).toISOString() : 'Queued'],
          ['Finished', t.finishedAt ? new Date(t.finishedAt).toISOString() : '—'],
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
        ]}
      />
      <Metrics trial={t} model={m} />
      <section>
        <h3>Parameters</h3>
        <pre>{JSON.stringify(t.params, null, 2)}</pre>
      </section>
      <section>
        <h3>Trial log</h3>
        <p className="inset">{t.log}</p>
      </section>
      {m && (
        <Button icon={Box} onClick={() => show({ type: 'model', id: m.id })}>
          Inspect model artifacts & lineage
        </Button>
      )}
    </div>
  )
}
export function ModelDetail({ id }: { id: string }) {
  const { db, p, show, notify } = useWorkspace(),
    m = byId(db.models, id),
    e = db.experiments.find((row) => row.id === m.experimentId),
    t = db.trials.find((row) => row.id === m.trialId),
    decision = selectedBy(db, id),
    a = useAction()
  const [tab, setTab] = useState('Evidence'),
    current = p.championId === id
  const originRows: [string, ReactNode][] =
    e && t
      ? [
          [
            'Experiment',
            <TextLink onClick={() => show({ type: 'experiment', id: e.id })}>{e.name}</TextLink>,
          ],
          [
            'Trial',
            <TextLink onClick={() => show({ type: 'trial', id: t.id })}>
              Trial {t.number} · {t.state}
            </TextLink>,
          ],
          ['Training duration', duration(t.duration)],
        ]
      : [
          ['Pipeline model version', m.pipelineVersion],
          ['Pipeline run', <ArtifactPath value={m.provenance.pipeline_run_ref} />],
          [
            'Candidate review',
            <TextLink onClick={() => show({ type: 'release', id })}>
              View challenger comparison
            </TextLink>,
          ],
        ]
  return (
    <div className="stack">
      <div className="badges">
        {badgesFor(db, p, m).map((s) => (
          <Badge key={s} value={s} />
        ))}
        <span className="pill slate">Artifact registered</span>
      </div>
      <div className="actions wrap">
        {decision && (
          <Button variant="primary" icon={Copy} onClick={() => show({ type: 'handoff', id })}>
            {current ? 'Copy Champion Info' : 'Historical Model Info'}
          </Button>
        )}
        {!current && (
          <Button
            icon={m.archived ? RotateCcw : Archive}
            onClick={() =>
              a.run(async () => {
                await transaction((d) => archiveModel(d, id))
                notify(m.archived ? 'Model restored.' : 'Model archived.')
              })
            }
          >
            {m.archived ? 'Restore' : 'Archive Model'}
          </Button>
        )}
      </div>
      <ErrorBox text={a.error} />
      <Tabs
        items={['Evidence', 'Artifacts & runtime', 'Training lineage']}
        value={tab}
        onChange={setTab}
      />
      {tab === 'Evidence' ? (
        <>
          <KeyValues
            rows={[
              ['Model version', m.id],
              ...originRows,
              ['Saved at', fmtDate(m.createdAt, true) + ' · ' + fmtTime(m.createdAt)],
            ]}
          />
          <Metrics trial={t} model={m} />
          <ModelCheck model={m} />
          <h3>Selection evidence</h3>
          {db.decisions
            .filter((d) => d.challengerId === id || d.previousChampionId === id)
            .toReversed()
            .map((d) => (
              <button
                className="evidence-link"
                key={d.id}
                onClick={() => show({ type: 'decision', id: d.id })}
              >
                <Badge value={d.outcome} />
                <span>{d.reason}</span>
                <ChevronRight size={16} />
              </button>
            ))}
          {!db.decisions.some((d) => d.challengerId === id || d.previousChampionId === id) && (
            <p className="muted">No completed champion comparison references this model.</p>
          )}
        </>
      ) : tab === 'Artifacts & runtime' ? (
        <>
          <KeyValues
            rows={Object.entries(m.artifacts).map(([k, v]) => [k, <ArtifactPath value={v} />])}
          />
          <h3>Runtime</h3>
          <KeyValues
            rows={[
              ['Framework', m.runtime.framework],
              ['Environment manifest', <ArtifactPath value={m.runtime.environment_uri} />],
            ]}
          />
          <details>
            <summary>
              {m.pipelineVersion
                ? 'Pinned artifact manifest reference'
                : 'Local artifact manifest preview'}
            </summary>
            <pre>
              {JSON.stringify(
                m.artifactManifest ??
                  (m.pipelineVersion
                    ? {
                        manifest_uri: m.artifacts.manifest_uri,
                        generation: m.artifacts.manifest_generation,
                      }
                    : {
                        status: 'Waiting for versioned manifest and object metadata',
                        reported: m.artifacts,
                      }),
                null,
                2,
              )}
            </pre>
          </details>
        </>
      ) : (
        <>
          <KeyValues
            rows={[
              [
                'Dataset snapshot',
                db.datasets.some((d) => d.id === m.training?.datasetId) ? (
                  <TextLink onClick={() => show({ type: 'dataset', id: m.training!.datasetId })}>
                    {dsName(db, m.training!.datasetId)}
                  </TextLink>
                ) : (
                  m.training?.datasetId || 'Unreported'
                ),
              ],
              [
                'Split assignment',
                db.assignments.some((d) => d.id === m.training?.assignmentId) ? (
                  <TextLink onClick={() => show({ type: 'assignment', id: m.training!.assignmentId })}>
                    {splitName(db, m.training!.assignmentId)}
                  </TextLink>
                ) : (
                  m.training?.assignmentId || 'Unreported'
                ),
              ],
              ['Target / horizon', m.target ? m.target + ' / ' + m.horizon + ' days' : 'Unreported'],
              ...(e?.searchSpaceId
                ? [
                    [
                      'Search-space snapshot',
                      <TextLink onClick={() => show({ type: 'space', id: e.searchSpaceId })}>
                        {spaceName(db, e.searchSpaceId)}
                      </TextLink>,
                    ] as [string, ReactNode],
                  ]
                : []),
              ['Pipeline reference', <ArtifactPath value={m.provenance.pipeline_run_ref} />],
              ['Code version', m.provenance.code_version_ref],
              ['Rendered report', <ArtifactPath value={m.provenance.notebook_uri} />],
            ]}
          />
          {Object.keys(m.parameters).length > 0 && (
            <>
              <h3>Selected parameters</h3>
              <pre>{JSON.stringify(m.parameters, null, 2)}</pre>
            </>
          )}
          {e && t && (
            <details>
              <summary>Local rendered notebook preview</summary>
              <div className="inset">
                <h3>{e.name}</h3>
                <p>
                  {m.provenance.notebook_uri
                    ? 'Synthetic training report for ' + m.name + '.'
                    : 'No rendered report was supplied.'}
                </p>
                {m.provenance.notebook_uri && (
                  <>
                    <p>
                      Trial {t.number} used {Object.keys(t.params).length} parameters. {t.log}
                    </p>
                    <Metrics trial={t} />
                  </>
                )}
              </div>
            </details>
          )}
        </>
      )}
    </div>
  )
}
export function DecisionDetail({ id }: { id: string }) {
  const { db, p, show, go } = useWorkspace(),
    d = byId(db.decisions, id),
    policy = d.policy,
    prior =
      d.previousChampionId &&
      db.decisions.findLast(
        (x) =>
          x.at < d.at &&
          x.championId === d.previousChampionId &&
          x.evaluationId !== d.evaluationId &&
          x.policy.metric === policy.metric,
      )
  return (
    <div className="stack">
      <div className="actions">
        <Badge value={d.outcome} />
        <span className="pill slate">Revision {d.revision}</span>
      </div>
      <h3>
        {d.outcome === 'Champion updated' ? 'Challenger promoted to champion' : 'Incumbent retained'}
      </h3>
      <DecisionPopulation decision={d}/><p className="decision-reason">{d.reason}</p>
      <div className="score-pair">
        <div>
          <span>Previous champion</span>
          <strong title={d.previousScore === null ? undefined : String(d.previousScore)}>
            {d.previousScore === null ? '—' : selectionScore(d.previousScore)}
          </strong>
          {d.previousChampionId ? (
            <TextLink onClick={() => show({ type: 'model', id: d.previousChampionId! })}>
              {modelName(db, d.previousChampionId)}
            </TextLink>
          ) : (
            <small>First selection</small>
          )}
        </div>
        <div>
          <span>Challenger</span>
          <strong title={String(d.challengerScore)}>{selectionScore(d.challengerScore)}</strong>
          <TextLink onClick={() => show({ type: 'model', id: d.challengerId })}>
            {modelName(db, d.challengerId)}
          </TextLink>
        </div>
      </div>
      {prior && (
        <Note>
          The incumbent previously scored {metricScore(prior.score, policy.metric)} on{' '}
          {evName(db, prior.evaluationId)}. This decision used its{' '}
          {metricScore(d.previousScore!, policy.metric)} result on {evName(db, d.evaluationId)}.
        </Note>
      )}
      <KeyValues
        rows={[
          [
            'Evaluation version',
            <TextLink onClick={() => show({ type: 'evaluationInfo', id: d.evaluationId })}>
              {evName(db, d.evaluationId)}
            </TextLink>,
          ],
          ['Selection rule', policy.direction + ' ' + policy.label],
          ['Policy snapshot', 'v' + policy.version + ' · ' + policy.id],
          [
            'Minimum improvement',
            policy.threshold + (policy.mode === 'percentage' ? '% relative' : ' absolute'),
          ],
          ['Absolute improvement', d.improvement ?? 'No baseline'],
          ['Relative improvement', d.percentage === null ? 'Undefined' : d.percentage + '%'],
          ['Decision time', new Date(d.at).toISOString()],
          ['Decision ID', d.id],
          [
            'Challenger submission',
            <TextLink onClick={() => show({ type: 'release', id: d.challengerId })}>
              {modelName(db, d.challengerId)}
            </TextLink>,
          ],
        ]}
      />
      <div className="actions wrap">
        {d.outcome === 'Champion updated' && (
          <Button
            variant="primary"
            icon={Copy}
            onClick={() => show({ type: 'handoff', id: d.championId })}
          >
            {p.championId === d.championId ? 'Copy Champion Info' : 'Historical Model Info'}
          </Button>
        )}
        {p.championId === d.championId && p.revision === d.revision && (
          <Button onClick={() => go('environments')}>Review release path</Button>
        )}
        {d.previousChampionId && (
          <Button
            icon={GitCompareArrows}
            onClick={() =>
              show({ type: 'compare', ids: [d.previousChampionId!, d.challengerId], decisionId: id })
            }
          >
            Compare decision models
          </Button>
        )}
      </div>
      <details>
        <summary>Immutable decision record</summary>
        <pre>{JSON.stringify(d, null, 2)}</pre>
      </details>
    </div>
  )
}
export function Handoff({ id }: { id: string }) {
  const { db, p, go, notify } = useWorkspace(),
    [data] = useState(() => exportHandoff(db, id)),
    a = useAction(),
    copy = useCopy(),
    json = JSON.stringify(data, null, 2)
  function download() {
    downloadJson(json, data.project_id + '-champion-r' + data.champion_revision + '.json')
    notify('Champion JSON download started.')
  }
  return (
    <div className="stack">
      <div className="handoff-summary">
        <span className="champion-label">
          <Crown size={15} />
          {p.championId === id ? 'Project Champion' : 'Historical Model Info'}
        </span>
        <h3>{modelName(db, id)}</h3>
        <p>
          Revision {data.champion_revision} · {metricScore(data.selection.score, data.selection.metric)}{' '}
          {byId(db.decisions, data.selection.decision_id).policy.label} ·{' '}
          {evName(db, data.evaluation.version_id)}
        </p>
      </div>
      {p.championId === id && <Button onClick={() => go('environments')}>View environment handoffs</Button>}
      <Field label="Pinned model artifact">
        <input
          readOnly
          className="mono"
          value={data.artifacts.model_uri}
          onFocus={(e) => e.target.select()}
        />
      </Field>
      <div className="actions wrap">
        <Button variant="primary" icon={Copy} onClick={() => a.run(() => copy(json, 'Champion JSON'))}>
          Copy JSON
        </Button>
        <Button icon={Copy} onClick={() => a.run(() => copy(data.artifacts.model_uri, 'GCS URI'))}>
          Copy GCS URI
        </Button>
        <Button icon={Download} onClick={() => a.run(download)}>
          Download JSON
        </Button>
      </div>
      <ErrorBox text={a.error} />
      <div className="code-preview">
        <div>
          <FileCode2 size={16} />
          champion-r{data.champion_revision}.json<span>JSON</span>
        </div>
        <pre tabIndex={0}>{json}</pre>
      </div>
    </div>
  )
}
export function CompareModels({ ids, decisionId }: { ids: string[]; decisionId?: string }) {
  const { db, p, show } = useWorkspace(),
    models = ids.map((id) => byId(db.models, id)),
    decision = decisionId ? byId(db.decisions, decisionId) : undefined,
    pol = decision?.policy ?? activePolicy(db, p)
  const exps = models.map((m) => db.experiments.find((e) => e.id === m.experimentId)),
    trials = models.map((m) => db.trials.find((t) => t.id === m.trialId))
  const validation = exps.map((e, i) => e && trials[i] && validationMetric(db, e, trials[i])),
    match = validation.every(
      (v) =>
        v &&
        validation[0] &&
        v.metric === validation[0].metric &&
        sameContext(v.context, validation[0].context),
    )
  const results = models.map((model) => comparisonResult(db, model, pol, decision))
  const comparable = comparableScores(db, models, results)
  const scores = results.flatMap(({ score }) => (score === undefined ? [] : [score]))
  const best = comparable
    ? pol.direction === 'maximize'
      ? Math.max(...scores)
      : Math.min(...scores)
    : undefined
  const tied = best !== undefined && scores.filter((score) => score === best).length > 1
  const incumbentIndex = models.findIndex((m) => m.id === p.championId)
  const delta =
    comparable && !decision && scores.length === 2 && incumbentIndex >= 0
      ? applyThreshold(scores[1 - incumbentIndex], scores[incumbentIndex], pol)
      : undefined
  const change = pol.mode === 'percentage' ? delta?.percentage : delta?.improvement
  const changeUnit = pol.mode === 'percentage' ? '% relative' : ' absolute'
  const related = models.filter(
    (m) => m.pipelineVersion || db.experiments.some((e) => e.winnerId === m.id),
  )
  const [differencesOnly, setDifferencesOnly] = useState(false)
  const parameterNames = [...new Set(models.flatMap((m) => Object.keys(m.parameters)))].sort()
  type Row = { label: string; values: (string | undefined)[]; keys?: (string | undefined)[] }
  const rows: Row[] = [
    { label: 'Model version', values: models.map((m) => m.pipelineVersion ?? m.id) },
    {
      label: 'Current designation',
      values: models.map((m) => badgesFor(db, p, m).join(' · ') || 'Registered'),
    },
    {
      label: 'Training recipe',
      values: models.map((m) => {
        const recipe = m.vertexSource?.recipe
        return recipe && recipe.name + ' · ' + recipe.version
      }),
      keys: models.map((m) => m.vertexSource?.recipe?.digest),
    },
    { label: 'Framework', values: models.map((m) => m.runtime.framework) },
    {
      label: 'Validation score',
      values: validation.map((v) => v && metricScore(v.value, v.metric) + ' ' + v.metric),
    },
    {
      label: 'Validation context',
      values: validation.map(
        (v) =>
          v &&
          [
            dsName(db, v.context.datasetId),
            splitName(db, v.context.assignmentId),
            v.context.scoringId,
          ].join(' / '),
      ),
      keys: validation.map((v) => v && JSON.stringify(v.context)),
    },
    {
      label: 'Training dataset',
      values: models.map((m) => m.training && dsName(db, m.training.datasetId)),
      keys: models.map((m) => m.training?.datasetId),
    },
    {
      label: 'Split strategy',
      values: models.map((m) => {
        const split = db.assignments.find((s) => s.id === m.training?.assignmentId)
        return (
          split &&
          strategyName(byId(db.definitions, split.definitionId).config) +
            ' · assignment v' +
            split.version
        )
      }),
      keys: models.map((m) => m.training?.assignmentId),
    },
    { label: 'Training duration', values: trials.map((t) => t && duration(t.duration)) },
    ...parameterNames.map((name) => ({
      label: name,
      values: models.map((m) =>
        m.parameters[name] === undefined ? undefined : String(m.parameters[name]),
      ),
    })),
    { label: 'Model artifact', values: models.map((m) => m.artifacts.model_uri) },
    { label: 'Preprocessor', values: models.map((m) => m.artifacts.preprocessing_uri) },
  ]
  const visibleRows = rows.filter(
    ({ values, keys }) =>
      values.some((value) => value !== undefined) &&
      (!differencesOnly || new Set(keys ?? values).size > 1),
  )
  return (
    <div className="stack compare-models">
      <section className="comparison-summary" aria-label="Held-out comparison">
        <div className="between wrap">
          <h3>Held-out {pol.label}</h3>
          <span>
            {evName(db, pol.evaluationId)} · {pol.direction === 'maximize' ? 'Higher' : 'Lower'} is
            better
          </span>
        </div>
        <div className="comparison-scores">
          {models.map((model, i) => {
            const result = results[i]
            const leading = result.score !== undefined && result.score === best
            const role = decision
              ? model.id === decision.challengerId
                ? 'Challenger'
                : 'Incumbent at decision'
              : badgesFor(db, p, model)[0] ?? familyLabel(model.family)
            return (
              <div className="comparison-score" key={model.id} data-leading={leading}>
                <small>{role}</small>
                <TextLink onClick={() => show({ type: 'model', id: model.id })}>{model.name}</TextLink>
                {models.some((other) => other.id !== model.id && other.name === model.name) && (
                  <code>{model.pipelineVersion ?? model.id}</code>
                )}
                <strong title={result.score === undefined ? undefined : String(result.score)}>
                  {result.score === undefined ? '—' : selectionScore(result.score)}
                </strong>
                <span>
                  {result.score === undefined
                    ? (result.state ?? 'Awaiting evaluation')
                    : evidenceLabel(result.kind)}
                  {leading && (tied ? ' · Tied best' : ' · Best score')}
                </span>
              </div>
            )
          })}
        </div>
        {decision ? (
          <p>
            <b>{decision.outcome}.</b> {decision.reason}
          </p>
        ) : delta ? (
          <p>
            Improvement over current champion{' '}
            <b>
              {change == null
                ? 'undefined (zero baseline)'
                : (change > 0 ? '+' : '') + metricScore(change, pol.metric) + changeUnit}
            </b>
            {' · '}Policy minimum {pol.threshold}
            {changeUnit}
          </p>
        ) : scores.length < models.length ? (
          <p>
            {scores.length} of {models.length} models have a completed result on this holdout.
          </p>
        ) : (
          !comparable && <p>Ranking requires matching held-out populations and scoring evidence.</p>
        )}
      </section>
      {!match && validation.some(Boolean) && (
        <Note>
          Validation metrics or their dataset, membership, or scoring contexts differ. These validation
          scores cannot be ranked together.
        </Note>
      )}
      <div className="between wrap">
        <h3>Training details</h3>
        <Checkbox checked={differencesOnly} onChange={setDifferencesOnly}>
          Show differences only
        </Checkbox>
      </div>
      <div className="table-scroll">
        <table className="comparison-table" aria-label="Model evidence and training details">
          <thead>
            <tr>
              <th scope="col">Evidence</th>
              {models.map((m) => (
                <th scope="col" key={m.id}>
                  {m.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map(({ label, values, keys }) => (
              <tr key={label}>
                <th scope="row">{label}</th>
                {values.map((value, i) => (
                  <td key={models[i].id} title={keys?.[i]}>
                    {value?.startsWith('gs://') ? (
                      <ArtifactPath value={value} />
                    ) : (
                      (value ?? 'Unreported')
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {related.length > 0 && <h3>Release reviews</h3>}
      {related.map((m) => {
        const d = db.decisions.find((d) => d.challengerId === m.id)
        return (
          <TextLink
            key={m.id}
            onClick={() => show(d ? { type: 'decision', id: d.id } : { type: 'release', id: m.id })}
          >
            {m.name} · {d?.outcome || 'Inspect pending evaluation'}
          </TextLink>
        )
      })}
    </div>
  )
}
