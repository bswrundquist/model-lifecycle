import { useEffect, useState } from 'react'
import { comparisonResult } from '../domain/comparison'
import { ModelAction } from '../components/ModelAction'
import { ModelCheck } from '../components/ModelCheck'
import { ModelNavigation } from '../components/ModelNavigation'
import { candidateHistory, monthName, type CandidateRun } from '../domain/modelHistory'
import { referenceMeasurement } from '../domain/verification'
import { matchesBinding, activeBinding } from '../domain/bindings'
import { resourcesFor } from '../domain/cloud'
import { pipelineRequest } from '../components/usePipelineCatalog'
import { supportsScoring, type RecipeIdentity, familyLabel } from '../domain/pipelines'
import { evidenceLabel } from '../domain/evidence'
import { Box, Copy, GitCompareArrows, Layers3, Plus, RotateCcw } from 'lucide-react'
import { vertexConsole } from '../domain/vertex'
import { useWorkspace } from '../components/workspace'
import { RecordLink } from '../components/RecordLink'
import {
  ArtifactPath,
  Badge,
  Button,
  Checkbox,
  dsName,
  Empty,
  ErrorBox,
  evName,
  Field,
  fmtDate,
  KeyValues,
  selectionScore,
  Note,
  PageTitle,
  SearchBox,
  splitName,
  Tabs,
  TextLink,
  useAction,
} from '../components/ui'
import { matchingJob, recordHeldOutResult, retryJob } from '../domain/engine'
import {
  challengerExample,
  parseChallengerReport,
  promotionStatus,
  reportForModel,
  submitChallenger,
  type ChallengerExample,
  type ChallengerReport,
} from '../domain/releases'
import { transaction } from '../domain/store'
import { activePolicy, byId, type Model } from '../domain/types'
import { EvaluatorGrant } from '../components/EvaluatorGrant'

function HistoricalRecipe({ run }: { run: string }) {
  const [recipe, setRecipe] = useState<RecipeIdentity | null>(null)
  useEffect(() => {
    let active = true
    pipelineRequest<RecipeIdentity | null>('/api/pipelines/history?run=' + encodeURIComponent(run))
      .then((value) => {
        if (active && value?.template) setRecipe(value)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [run])
  return (
    recipe && (
      <p>
        Training pipeline · {recipe.name} · {recipe.version} · <code>{recipe.digest}</code>
      </p>
    )
  )
}

function versionLabel(model: Model) {
  const version = model.pipelineVersion ?? model.id
  return version.length > 26 ? version.slice(0, 12) + '…' + version.slice(-8) : version
}

export function ChallengerTable({
  rows,
  selected,
  select,
}: {
  rows: { model: Model; at?: number; dateLabel?: CandidateRun['dateLabel'] }[]
  selected?: string[]
  select?: (ids: string[]) => void
}) {
  const { db, p, show } = useWorkspace()
  if (!rows.length)
    return (
      <Empty
        icon={GitCompareArrows}
        title="No challengers in this view"
        message="Submit a pipeline’s selected model or adjust the filters."
      />
    )
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            {select && <th scope="col">Compare</th>}
            <th>Challenger</th>
            <th>Champion decision</th>
            <th>Held-out score</th>
            {select && <th>Training data</th>}
            <th>{select ? 'Run date' : 'Registered'}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ model: m, at, dateLabel }) => {
            const d = db.decisions.find((row) => row.challengerId === m.id)
            const policy = d?.policy ?? activePolicy(db, p)
            const score = d?.challengerScore ?? matchingJob(db, m.id, policy)?.score
            const repeatedName = db.models.some((model) => model.projectId === p.id && model.id !== m.id && model.name === m.name)
            const snapshot = select && db.datasets.find((dataset) => dataset.id === m.training?.datasetId)
            return (
              <tr key={m.id}>
                {select && selected && (
                  <td>
                    <input
                      type="checkbox"
                      aria-label={'Compare ' + m.name + (repeatedName ? ' ' + (m.pipelineVersion ?? m.id) : '')}
                      checked={selected.includes(m.id)}
                      disabled={!selected.includes(m.id) && selected.length >= 4}
                      onChange={(event) =>
                        select(
                          event.target.checked
                            ? [...selected, m.id]
                            : selected.filter((id) => id !== m.id),
                        )
                      }
                    />
                  </td>
                )}
                <td>
                  <RecordLink className="table-title" record={{ type: 'release', id: m.id }}>
                    {m.name}
                  </RecordLink>
                  <small>
                    {m.id === p.championId ? 'Current champion' : familyLabel(m.family)}
                    {m.archived && ' · Archived'}
                  </small>
                  {repeatedName && <small title={m.pipelineVersion ?? m.id}><code>{versionLabel(m)}</code></small>}
                </td>
                <td>
                  <Badge value={d?.outcome ?? promotionStatus(db, p, m.id)} />
                  {select && d && <small><RecordLink record={{ type: 'decision', id: d.id }}>View decision</RecordLink></small>}
                </td>
                <td>
                  {score === undefined ? (
                    'Pending'
                  ) : (
                    <span className="mono" title={String(score)}>{selectionScore(score)}</span>
                  )}
                  <small>
                    {policy.label} · {evName(db, policy.evaluationId)}
                  </small>
                </td>
                {select && <td>{snapshot ? (
                  <>
                    <TextLink onClick={() => show({ type: 'dataset', id: snapshot.id })}>{snapshot.name}</TextLink>
                    <small>{snapshot.start} – {snapshot.end}</small>
                  </>
                ) : m.training?.datasetId ? <span title={m.training.datasetId}>Awaiting snapshot registration</span> : 'Unreported'}</td>}
                <td className="nowrap">{fmtDate(at ?? m.createdAt, true)}{dateLabel && <small>{dateLabel}</small>}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

export function Challengers() {
  const { db, p, go, show } = useWorkspace()
  const [query, setQuery] = useState(''),
    [status, setStatus] = useState('All decisions')
  const [archived, setArchived] = useState(false),
    [ids, setIds] = useState<string[]>([])
  const [month, setMonth] = useState('')
  const runs = candidateHistory(db, p.id)
  const months = [...new Set(runs.map((run) => run.month))]
  const champion = db.models.find((model) => model.id === p.championId)
  const implicitChampion = ids.length === 1 && p.championId !== ids[0] ? p.championId : null
  const comparisonIds = implicitChampion ? [implicitChampion, ...ids] : ids
  const needsDataset =
    db.mode === 'live' &&
    !activePolicy(db, p).evaluationId &&
    Object.hasOwn(activeBinding('dev').horizons, p.id) &&
    matchesBinding(resourcesFor(p, 'dev'), activeBinding('dev'))
  const groups = new Map<string, CandidateRun[]>()
  const search = query.toLowerCase()
  for (const run of runs) {
    const m = run.model
    if ((month && month !== run.month) || (m.archived && !archived)) continue
    if (status !== 'All decisions' && promotionStatus(db, p, m.id) !== status) continue
    if (![m.name, m.pipelineVersion, m.provenance.pipeline_run_ref, m.artifacts.model_uri].join(' ').toLowerCase().includes(search)) continue
    const group = groups.get(run.month)
    if (group) group.push(run)
    else groups.set(run.month, [run])
  }
  return (
    <>
      <PageTitle title="Models" subtitle="Review challengers against the Dev champion, grouped by run month. Select up to four versions to compare held-out scores and training settings.">
        {db.mode === 'live' && <Button onClick={() => go('pipelines')}>Choose a pipeline</Button>}
        <Button
          icon={Plus}
          variant={db.mode === 'demo' ? 'primary' : 'secondary'}
          onClick={() => show({ type: 'submit' })}
        >
          {db.mode === 'demo' ? 'Submit Challenger' : 'Import pipeline report'}
        </Button>
      </PageTitle>
      <ModelNavigation />
      {champion && (
        <section className="current-model" aria-label="Current Dev champion">
          <div>
            <small>Current Dev champion · Revision {p.revision}</small>
            <h2><TextLink onClick={() => show({ type: 'model', id: champion.id })}>{champion.name}</TextLink></h2>
          </div>
          <TextLink onClick={() => go('environments')}>View promotion</TextLink>
        </section>
      )}
      <section className="card table-card">
        <div className="card-heading"><div>
          <h2>Retraining history</h2>
          <p>Each month shows the candidates, their training data, and whether they replaced the champion. Imported models use their registration date when the training date is unknown.</p>
          <details className="retraining-guide">
            <summary>How do I retrain next month?</summary>
            <ol>
              <li>Keep the same project for the same outcome and prediction horizon. In Data, register the snapshot for the new training period.</li>
              <li>Use a compatible pipeline to train a new version, or import its completed report. The new candidate appears in this history.</li>
              <li>Evaluate the candidate and champion on the same held-out examples. The project keeps the champion unless the candidate meets its improvement rule.</li>
            </ol>
          </details>
        </div></div>
        {runs.length ? (
          <>
            <div className="toolbar">
              <SearchBox value={query} set={setQuery} placeholder="Search models or pipeline runs…" />
              <select value={month} aria-label="Run month" onChange={(e) => setMonth(e.target.value)}>
                <option value="">All months</option>
                {months.map((key) => <option key={key} value={key}>{monthName(key)}</option>)}
              </select>
              <select
                value={status}
                aria-label="Champion decision"
                onChange={(e) => setStatus(e.target.value)}
              >
                {[
                  'All decisions',
                  'Evaluating challenger',
                  'Ready to evaluate',
                  'Awaiting measured evaluation',
                  'Awaiting comparable results',
                  'Champion updated',
                  'Champion retained',
                ].map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
              <Checkbox checked={archived} onChange={setArchived}>
                Show Archived
              </Checkbox>
              {ids.length > 0 && (
                <Button small variant="text" onClick={() => setIds([])}>
                  Clear selection
                </Button>
              )}
              <Button
                small
                icon={GitCompareArrows}
                disabled={comparisonIds.length < 2}
                onClick={() => show({ type: 'compare', ids: comparisonIds })}
              >
                {implicitChampion ? 'Compare with champion' : `Compare (${ids.length}/4)`}
              </Button>
            </div>
            {[...groups].map(([key, group]) => (
              <section key={key} aria-label={monthName(key)} className="run-month">
                <h3>{monthName(key)}</h3>
                <ChallengerTable rows={group} selected={ids} select={setIds} />
              </section>
            ))}
            {!groups.size && <Empty title="No matching candidates" message="Try another month, name, or decision." />}
          </>
        ) : (
          <Empty
            icon={GitCompareArrows}
            title="No challengers yet"
            message={
              needsDataset
                ? 'Register a training dataset to run the first pipeline.'
                : 'Submit a candidate to review its performance on held-out data.'
            }
          >
            {needsDataset && <ModelAction />}
          </Empty>
        )}
      </section>
      {db.mode === 'live' && referenceMeasurement(p.id) && (
        <a className="library-footer text-link" href={'#/' + encodeURIComponent(p.id) + '/verification/reference'}>Inspect reference run</a>
      )}
    </>
  )
}

export function HeldOutEvaluation({ model }: { model: Model }) {
  const { db, p, show, go, notify } = useWorkspace(),
    d = db.decisions.find((d) => d.challengerId === model.id),
    policy = d?.policy ?? activePolicy(db, p),
    incumbent = d ? d.previousChampionId : p.championId,
    ids = [...new Set([...(incumbent ? [incumbent] : []), model.id])],
    a = useAction()
  const [externalRuns, setExternalRuns] = useState<Record<string, string>>({})
  if (!policy.evaluationId)
    return (
      <Note>
        Register the original dataset and select a held-out evaluation.{' '}
        <Button onClick={() => go('data')}>Open project data</Button>
      </Note>
    )
  const evaluation = byId(db.evaluations, policy.evaluationId)
  return (
    <div className="stack">
      <div className="section-title">
        <h3>Held-out Evaluation</h3>
        <button
          className="eval-chip"
          onClick={() => show({ type: 'evaluationInfo', id: policy.evaluationId })}
        >
          <Layers3 size={13} />
          {evName(db, policy.evaluationId)}
        </button>
      </div>
      <p className="muted">An evaluation scores predictions on data set aside before training. The challenger and the current champion use the same holdout and scoring rules so their results can be compared.</p>
      {policy.metric === 'roc_auc' && <p className="muted">ROC AUC measures how well the model ranks positive cases above negative ones. A score of 0.5 is chance-level ranking and 1.0 is perfect.</p>}
      {policy.metric === 'rmse' && <p className="muted">RMSE measures prediction error in the units of the target and gives larger errors more weight. A lower score is better.</p>}
      {!d && (
        <p className="muted">
          {incumbent
            ? `To replace the champion, the candidate needs a strictly better ${policy.label} and at least ${policy.threshold}${policy.mode === 'percentage' ? '% relative' : ' absolute'} improvement on this holdout.`
            : 'A successful evaluation selects the first champion.'}{' '}
          {db.mode === 'demo' ? 'Demo scores are simulated.' : 'Live promotion requires verified measurements.'}
        </p>
      )}
      {!d && model.vertexSource && incumbent && !matchingJob(db, incumbent, policy)?.measurement?.proof && (
        <Note>Score the current champion on the same holdout to complete this comparison.</Note>
      )}
      <div className="evaluation-jobs">
        {ids.map((id) => {
          const j = matchingJob(db, id, policy),
            subject = byId(db.models, id),
            run = db.experiments.find((e) => e.id === subject.experimentId)
          const result = comparisonResult(db, subject, policy, d)
          const externalRun = externalRuns[id] ?? ''
          const builtIn =
            db.mode === 'live' &&
            subject.vertexSource &&
            supportsScoring(subject.family) &&
            policy.metric === 'roc_auc' &&
            evaluation.scoringId === 'scoring-v1' &&
            subject.training?.assignmentId === evaluation.assignmentId
          return (
            <div key={id} className="job-card">
              <div className="between">
                <strong>{id === model.id ? 'Challenger' : d ? 'Champion at the time' : 'Current champion'}</strong>
                <Badge value={result.state ?? 'Awaiting evaluation'} />
              </div>
              <TextLink onClick={() => show({ type: 'model', id })}>{subject.name}</TextLink>
              {incumbent && model.name === byId(db.models, incumbent).name && (
                <small title={subject.pipelineVersion ?? subject.id}><code>{versionLabel(subject)}</code></small>
              )}
              {result.score !== undefined && (
                <div className="evaluation-score">
                  <strong title={String(result.score)}>{selectionScore(result.score)}</strong>
                  <span>{policy.label} · {evidenceLabel(result.kind)}</span>
                  {result.measurement && (
                    <small>{result.measurement.rows.toLocaleString()} held-out observations</small>
                  )}
                </div>
              )}
              {!d && j?.state !== 'completed' && <p>{j?.reason}</p>}
              {!d && id === incumbent &&
                j?.finishedAt !== undefined &&
                j.finishedAt < model.createdAt &&
                j.state === 'completed' && <small>Previously scored on this holdout</small>}
              {!d && j &&
                (['failed', 'blocked'].includes(j.state) ||
                  (db.mode === 'live' &&
                    policy.id === p.policyId &&
                    subject.pipelineVersion &&
                    !j.measurement?.proof)) && (
                  <div className="actions wrap">
                    {builtIn && (
                      <Button
                        small
                        disabled={a.busy}
                        onClick={() =>
                          a.run(async () => {
                            const response = await fetch(
                              '/api/vertex/evaluate?binding=' +
                                encodeURIComponent(subject.vertexSource!.binding ?? '') +
                                '&run=' +
                                encodeURIComponent(subject.vertexSource!.run) +
                                '&project=' +
                                encodeURIComponent(p.id),
                              {
                                method: 'POST',
                                headers: { 'X-Model-Lifecycle': 'workspace' },
                              },
                            )
                            const result = await response.json()
                            if (!response.ok) throw Error(result.error || 'Held-out evaluation failed.')
                            await transaction((draft) => {
                              const latest = byId(draft.projects, p.id)
                              if (
                                latest.policyId !== policy.id ||
                                latest.revision !== p.revision ||
                                latest.championId !== p.championId
                              )
                                throw Error(
                                  'Policy or incumbent changed during measurement. Reopen the comparison.',
                                )
                              recordHeldOutResult(draft, j.id, result)
                            })
                            notify('Held-out measurement recorded.')
                          })
                        }
                      >
                        {a.busy ? 'Evaluating…' : 'Evaluate on held-out data'}
                      </Button>
                    )}
                    {db.mode === 'demo' && (!subject.vertexSource || j.state === 'failed') && (
                      <Button
                        small
                        icon={RotateCcw}
                        onClick={() =>
                          a.run(async () => {
                            await transaction((d) => retryJob(d, j.id))
                            notify('Evaluation retry queued.')
                          })
                        }
                      >
                        Retry Evaluation
                      </Button>
                    )}
                    {db.mode === 'live' && subject.pipelineVersion && !builtIn && (
                      <details>
                        <summary>Verify external measurement</summary>
                        <Field label="Evaluator pipeline run">
                          <input value={externalRun} onChange={(e) => setExternalRuns({ ...externalRuns, [id]: e.target.value })} />
                        </Field>
                        <Button
                          disabled={a.busy || !externalRun.trim()}
                          onClick={() =>
                            a.run(async () => {
                              const params = new URLSearchParams({
                                model: subject.id,
                                run: externalRun.trim(),
                              })
                              const response = await fetch('/api/measurement/verify?' + params, {
                                method: 'POST',
                                headers: { 'X-Model-Lifecycle': 'workspace' },
                              })
                              const result = await response.json()
                              if (!response.ok)
                                throw Error(result.error || 'Unable to verify this result.')
                              await transaction((draft) => {
                                const latest = byId(draft.projects, p.id)
                                if (latest.policyId !== policy.id || latest.revision !== p.revision)
                                  throw Error('The active comparison changed. Reopen the review.')
                                recordHeldOutResult(draft, j.id, result)
                              })
                            })
                          }
                        >
                          Verify and record measurement
                        </Button>
                      </details>
                    )}
                    {j.state === 'blocked' && subject.pipelineVersion && !subject.training && (
                      <Button small onClick={() => show({ type: 'submit', modelId: subject.id })}>
                        Add training lineage
                      </Button>
                    )}
                    {j.state === 'blocked' &&
                      subject.training &&
                      (!db.datasets.some((d) => d.id === subject.training?.datasetId) ||
                        !db.assignments.some((a) => a.id === subject.training?.assignmentId)) && (
                        <Button small onClick={() => go('data')}>
                          Register training data
                        </Button>
                      )}
                    {j.state === 'blocked' && run?.externalId && (
                      <Button small onClick={() => show({ type: 'import', key: run.externalId! })}>
                        Correct Report
                      </Button>
                    )}
                    {j.state === 'blocked' && (
                      <Button variant="text" small onClick={() => go('settings')}>
                        Evaluation settings
                      </Button>
                    )}
                  </div>
                )}
            </div>
          )
        })}
      </div>
      {d ? (
        <div className="inset">
          <h3>Decision reason</h3>
          <p>
            {!model.pipelineVersion &&
            d.outcome === 'Champion retained' &&
            d.improvement !== null &&
            d.improvement > 0 &&
            (d.policy.mode === 'absolute' || d.percentage !== null)
              ? 'Experiment winner selected. Champion retained: required improvement was not met. '
              : ''}
            {d.reason}
          </p>
          <TextLink onClick={() => show({ type: 'decision', id: d.id })}>
            Inspect decision evidence
          </TextLink>
        </div>
      ) : null}
      <ErrorBox text={a.error} />
      <EvaluatorGrant error={a.error} />
    </div>
  )
}
export function ReleaseReview({ id }: { id: string }) {
  const { db, p, show, go } = useWorkspace(),
    m = byId(db.models, id)
  const experiment = db.experiments.find((e) => e.id === m.experimentId)
  const decision = db.decisions.find((d) => d.challengerId === id)
  const baseline = decision ? decision.previousChampionId : p.championId
  return (
    <div className="stack">
      <div className="between wrap">
        <Badge value={promotionStatus(db, p, id)} />
        <div className="actions wrap">
          {baseline && baseline !== id && (
            <Button small icon={GitCompareArrows}
              onClick={() => show({ type: 'compare', ids: [baseline, id], decisionId: decision?.id })}>
              {decision ? 'Compare decision models' : 'Compare with champion'}
            </Button>
          )}
          <Button small icon={Box} onClick={() => show({ type: 'model', id })}>
            Model details
          </Button>
          {p.championId === id && (
            <>
              <Button small icon={Copy} onClick={() => show({ type: 'handoff', id })}>
                Copy Champion Info
              </Button>
              <Button small variant="primary" onClick={() => go('environments')}>View promotion</Button>
            </>
          )}
        </div>
      </div>
      <HeldOutEvaluation model={m} />
      <ModelCheck model={m} />
      <section className="inset">
        <h3>{m.pipelineVersion ? 'Pipeline submission' : 'Training provenance'}</h3>
        <KeyValues
          rows={[
            ['Model version', m.pipelineVersion || m.id],
            [
              'Training run',
              m.vertexSource ? (
                <a href={vertexConsole(m.vertexSource.run)} target="_blank" rel="noreferrer">
                  {m.vertexSource.run}
                </a>
              ) : (
                <ArtifactPath value={m.provenance.pipeline_run_ref} />
              ),
            ],
            ...(m.vertexSource
              ? ([
                  ...(m.vertexSource.recipe ? [
                    ['Training pipeline', m.vertexSource.recipe.name + ' · ' + m.vertexSource.recipe.version],
                    ['Template digest', <code>{m.vertexSource.recipe.digest}</code>],
                    ...(m.vertexSource.experiment ? [['Exploration', m.vertexSource.experiment], ['Training parameters', JSON.stringify(m.vertexSource.parameters)]] : []),
                  ] as [string, React.ReactNode][] : []),
                  ['Vertex report', <ArtifactPath value={m.vertexSource.uri} />],
                  ['Report generation', m.vertexSource.generation],
                  ['Verified SHA-256', <code>{m.vertexSource.sha256}</code>],
                ] as [string, React.ReactNode][])
              : []),
            ['Model artifact', <ArtifactPath value={m.artifacts.model_uri} />],
            ['Artifact manifest', <ArtifactPath value={m.artifacts.manifest_uri} />],
            ['Manifest generation', m.artifacts.manifest_generation || 'Unreported'],
            [
              'Training snapshot',
              m.training && db.datasets.some((d) => d.id === m.training?.datasetId) ? (
                <TextLink onClick={() => show({ type: 'dataset', id: m.training!.datasetId })}>
                  {dsName(db, m.training.datasetId)}
                </TextLink>
              ) : (
                m.training?.datasetId || 'Awaiting lineage'
              ),
            ],
            [
              'Split assignment',
              m.training && db.assignments.some((s) => s.id === m.training?.assignmentId) ? (
                <RecordLink record={{ type: 'assignment', id: m.training.assignmentId }}>
                  {splitName(db, m.training.assignmentId)}
                </RecordLink>
              ) : (
                m.training?.assignmentId || 'Awaiting lineage'
              ),
            ],
          ]}
        />
        {m.vertexSource && !m.vertexSource.recipe && <HistoricalRecipe key={m.vertexSource.run} run={m.vertexSource.run} />}
        {experiment && (
          <TextLink onClick={() => show({ type: 'experiment', id: experiment.id })}>
            View historical experiment evidence
          </TextLink>
        )}
        {m.pipelineVersion && (
          <details>
            <summary>Submitted pipeline report</summary>
            <pre>{JSON.stringify(reportForModel(m), null, 2)}</pre>
          </details>
        )}
      </section>
    </div>
  )
}

export function SubmitChallenger({
  example,
  modelId,
}: {
  example?: ChallengerExample
  modelId?: string
}) {
  const { db, p, replace, notify } = useWorkspace()
  const [report, setReport] = useState<ChallengerReport>(() =>
    modelId ? reportForModel(byId(db.models, modelId)) : challengerExample(db, p, example),
  )
  const [tab, setTab] = useState<'Report details' | 'Pipeline JSON'>(
    db.mode === 'demo' || modelId ? 'Report details' : 'Pipeline JSON',
  )
  const [raw, setRaw] = useState(''),
    a = useAction()
  const policy = activePolicy(db, p),
    training = report.training_data
  const edit = (patch: Partial<ChallengerReport>) => setReport((old) => ({ ...old, ...patch }))
  function changeTab(next: typeof tab) {
    if (next === tab) return
    a.run(() => {
      if (next === 'Report details') setReport(parseChallengerReport(JSON.parse(raw)))
      else setRaw(JSON.stringify(report, null, 2))
      setTab(next)
    })
  }
  function trainingDataset(datasetId: string) {
    const split = db.assignments.find((s) => s.datasetId === datasetId && s.projectId === p.id)
    edit({
      training_data: datasetId
        ? {
            dataset_version_id: datasetId,
            split_version_id: split?.id ?? '',
            target: byId(db.datasets, datasetId).target,
            prediction_horizon_days: p.horizon,
          }
        : undefined,
    })
  }
  const selection = (
    <div className="form-grid">
      <Field label="Training dataset">
        <select
          value={training?.dataset_version_id ?? ''}
          onChange={(e) => trainingDataset(e.target.value)}
        >
          <option value="">Awaiting training lineage</option>
          {training && !db.datasets.some((d) => d.id === training.dataset_version_id) && (
            <option value={training.dataset_version_id}>
              {training.dataset_version_id} · Unregistered
            </option>
          )}
          {db.datasets
            .filter((d) => d.projectId === p.id)
            .map((d) => (
              <option key={d.id} value={d.id}>
                {dsName(db, d.id)}
              </option>
            ))}
        </select>
      </Field>
      <Field label="Training split assignment">
        <select
          disabled={!training}
          value={training?.split_version_id ?? ''}
          onChange={(e) =>
            training && edit({ training_data: { ...training, split_version_id: e.target.value } })
          }
        >
          <option value="">Select an assignment</option>
          {training?.split_version_id &&
            !db.assignments.some((a) => a.id === training.split_version_id) && (
              <option value={training.split_version_id}>
                {training.split_version_id} · Unregistered
              </option>
            )}
          {db.assignments
            .filter((s) => s.datasetId === training?.dataset_version_id)
            .map((s) => (
              <option key={s.id} value={s.id}>
                {splitName(db, s.id)}
              </option>
            ))}
        </select>
      </Field>
    </div>
  )
  async function submit() {
    const payload = tab === 'Pipeline JSON' ? JSON.parse(raw) : report
    const m = await transaction((draft) => submitChallenger(draft, p.id, payload))
    notify('Challenger report received.')
    replace({ type: 'release', id: m.id })
  }
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        a.run(submit)
      }}
    >
      <p className="muted">
        {modelId
          ? 'Select the dataset and split the pipeline actually used. The held-out evaluation resumes when the lineage is compatible.'
          : 'Submit the model your training pipeline selected. The example uses synthetic artifacts. Open Pipeline JSON to paste or load your own report.'}
      </p>
      {!modelId && (
        <Tabs items={['Report details', 'Pipeline JSON'] as const} value={tab} onChange={changeTab} />
      )}
      {tab === 'Pipeline JSON' ? (
        <>
          <Field label="Open a report file">
            <input
              type="file"
              accept=".json,application/json"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0]
                if (!file) return
                setRaw('')
                a.run(async () => {
                  const contents = await file.text()
                  setRaw(contents)
                  parseChallengerReport(JSON.parse(contents))
                })
              }}
            />
          </Field>
          <Field
            label="Challenger report (JSON)"
            help="A repeated report for the same run opens its existing comparison."
          >
            <textarea
              rows={17}
              spellCheck={false}
              className="code-editor"
              value={raw}
              onChange={(e) => setRaw(e.target.value)}
            />
          </Field>
          <a className="subtle-link" href="/challenger-report.schema.json" download>
            Download pipeline report schema
          </a>
        </>
      ) : (
        <>
          {!modelId && (
            <>
              <div className="form-grid">
                <Field label="Model name">
                  <input
                    value={report.name ?? ''}
                    onChange={(e) => edit({ name: e.target.value || undefined })}
                  />
                </Field>
                <Field label="Pipeline model version">
                  <input
                    required
                    value={report.model_version_id}
                    onChange={(e) => edit({ model_version_id: e.target.value })}
                  />
                </Field>
              </div>
              <Field label="Pipeline run reference">
                <input
                  required
                  className="mono"
                  value={report.pipeline_run_ref}
                  onChange={(e) => edit({ pipeline_run_ref: e.target.value })}
                />
              </Field>
              <Field label="Model artifact URI">
                <input
                  required
                  className="mono"
                  value={report.artifacts.model_uri}
                  onChange={(e) =>
                    edit({ artifacts: { ...report.artifacts, model_uri: e.target.value } })
                  }
                />
              </Field>
              <details>
                <summary>Versioned manifest, preprocessing and runtime</summary>
                <div className="stack inset">
                  {(
                    [
                      ['manifest_uri', 'Artifact manifest URI'],
                      ['manifest_generation', 'Manifest generation'],
                      ['preprocessing_uri', 'Preprocessing artifact URI'],
                      ['input_schema_uri', 'Input schema URI'],
                      ['output_schema_uri', 'Output schema URI'],
                    ] as const
                  ).map(([key, label]) => (
                    <Field key={key} label={label}>
                      <input
                        className="mono"
                        value={report.artifacts[key]}
                        onChange={(e) =>
                          edit({ artifacts: { ...report.artifacts, [key]: e.target.value } })
                        }
                      />
                    </Field>
                  ))}
                  <Field label="Framework">
                    <input
                      value={report.runtime.framework}
                      onChange={(e) =>
                        edit({ runtime: { ...report.runtime, framework: e.target.value } })
                      }
                    />
                  </Field>
                  <Field label="Runtime environment URI">
                    <input
                      className="mono"
                      value={report.runtime.environment_uri}
                      onChange={(e) =>
                        edit({ runtime: { ...report.runtime, environment_uri: e.target.value } })
                      }
                    />
                  </Field>
                </div>
              </details>
            </>
          )}
          {selection}
        </>
      )}
      <Note>
        Promotion uses held-out {policy.label} on {evName(db, policy.evaluationId)}.{' '}
        {p.championId ? (
          <>
            The project requires a strictly better score and at least {policy.threshold}
            {policy.mode === 'percentage' ? '% relative improvement' : ' absolute improvement'}.
          </>
        ) : (
          'A successful evaluation will establish the first champion.'
        )}
      </Note>
      <ErrorBox text={a.error} />
      <div className="form-footer">
        <Button
          variant="primary"
          type="submit"
          disabled={a.busy || (!!modelId && !training)}
          icon={GitCompareArrows}
        >
          {modelId ? 'Save training lineage' : 'Submit for evaluation'}
        </Button>
      </div>
    </form>
  )
}

export function ImportPipelineReport() {
  const { p, go, notify } = useWorkspace(),
    action = useAction()
  const [raw, setRaw] = useState('')
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        void action.run(async () => {
          const report = parseChallengerReport(JSON.parse(raw))
          const candidate = await transaction((db) => submitChallenger(db, p.id, report))
          go('challengers', p.id, { type: 'release', id: candidate.id })
          notify('Candidate received. Awaiting measured evaluation.')
        })
      }}
    >
      <p>
        Import the selected model from your training pipeline using project ID <code>{p.id}</code>.
        Register its original data and split to evaluate it.
      </p>
      <a className="text-link" href="/challenger-report.schema.json" download>Download pipeline report schema</a>
      <Field label="Pipeline report file">
        <input
          type="file"
          accept=".json,application/json"
          onChange={(e) => {
            const file = e.target.files?.[0]
            if (file) void action.run(async () => setRaw(await file.text()))
          }}
        />
      </Field>
      <Field label="Pipeline JSON">
        <textarea required rows={12} value={raw} onChange={(e) => setRaw(e.target.value)} />
      </Field>
      <ErrorBox text={action.error} />
      <Button variant="primary" type="submit" disabled={action.busy}>
        Import pipeline report
      </Button>
    </form>
  )
}
