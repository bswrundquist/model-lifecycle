import { decisionKind, evidenceLabel } from '../domain/evidence'
import { promotedDataSchema } from '../domain/qa'
import { useEffect, useState } from 'react'
import { ClipboardCheck, Copy, Download, FileJson, FlaskConical, Package, Settings2 } from 'lucide-react'
import {
  Button,
  downloadJson,
  Empty,
  ErrorBox,
  Field,
  fmtDate,
  fmtTime,
  focusCloudSettings,
  KeyValues,
  Note,
  PageTitle,
  useAction,
  useCopy,
} from '../components/ui'
import { useWorkspace } from '../components/workspace'
import { ModelAction } from '../components/ModelAction'
import { resourcesFor, stageName, stages } from '../domain/cloud'
import {
  environmentExport,
  handoffStatus,
  destinationFor,
  destinationProblem,
  prepareEnvironmentHandoff,
  projectHandoffs,
  sameMapping,
  servingRelease,
  simulateRelease,
  sourceForStage,
  type Destination,
  type EnvironmentHandoff,
} from '../domain/environments'
import { environmentRunProblem, simulateEnvironment, stageRecipe } from '../domain/environmentRuns'
import { activeBinding } from '../domain/bindings'
import { vertexConsole } from '../domain/vertex'
import { EvaluatorGrant } from '../components/EvaluatorGrant'
import { RecordLink } from '../components/RecordLink'
import { Snippet } from '../components/Snippet'
import './release-path.css'
import { transaction } from '../domain/store'
import { activePolicy, byId, selectedBy, type Environment, type EnvironmentResources } from '../domain/types'

function ResourceSummary({ value }: { value: EnvironmentResources }) {
  return (
    <KeyValues
      rows={[
        [
          'Vertex AI Pipelines',
          [value.pipelineProjectId, value.region].filter(Boolean).join(' · ') || 'Unconfigured',
        ],
        ['Data bucket', value.bucketName ? 'gs://' + value.bucketName : 'Unconfigured'],
        ['Data bucket project', value.bucketProjectId || 'Unconfigured'],
        [
          'Model artifact bucket',
          value.artifactBucket ? 'gs://' + value.artifactBucket : 'Unconfigured',
        ],
        ['Artifact bucket project', value.artifactProjectId || 'Unconfigured'],
        [
          'BigQuery dataset',
          [value.bigQueryProjectId, value.bigQueryDataset].filter(Boolean).join('.') || 'Unused',
        ],
        ['BigQuery job project', value.bigQueryJobProjectId || 'Unspecified'],
      ]}
    />
  )
}

type ReleaseSource = NonNullable<ReturnType<typeof sourceForStage>>

function PrepareHandoff({ stage, source }: { stage: Destination; source: ReleaseSource }) {
  const { db, p, show, go, chooseResources } = useWorkspace()
  const action = useAction()
  const resources = resourcesFor(p, stage)
  const problem = destinationProblem(db.mode, stage, resources)
  const revision = byId(db.decisions, source.decisionId).revision
  const training = byId(db.models, source.modelId).training
  const snapshot = training && byId(db.datasets, training.datasetId)
  const split = training && byId(db.assignments, training.assignmentId)
  if (problem)
    return (
      <>
        <p>{problem}</p>
        <Button
          onClick={() => {
            chooseResources(stage)
            go('settings')
            focusCloudSettings()
          }}
        >
          Configure {stageName[stage]} destination
        </Button>
      </>
    )
  return (
    <>
      {snapshot && split && <p>{snapshot.name} · {split.name}</p>}
      <Button
        variant="primary"
        disabled={action.busy}
        onClick={() =>
          action.run(async () => {
            let promotedData: EnvironmentHandoff['promotedData']
            if (db.mode !== 'demo') {
              const params = new URLSearchParams({ project: p.id, stage, decision: source.decisionId, qa: source.qaId ?? '' })
              const response = await fetch('/api/promotion/data?' + params, {
                method: 'POST', headers: { 'X-Model-Lifecycle': 'workspace' },
              })
              const result = await response.json()
              if (!response.ok) throw Error(result.error || 'Data promotion failed.')
              promotedData = promotedDataSchema.parse(result)
            }
            const handoff = await transaction((draft) =>
              prepareEnvironmentHandoff(draft, {
                projectId: p.id,
                stage,
                decisionId: source.decisionId,
                qaId: source.qaId,
                promotedData,
                resources,
              }),
            )
            show({ type: 'environmentHandoff', id: handoff.id })
          })
        }
      >
        {action.busy ? (db.mode === 'demo' ? 'Preparing handoff…' : 'Copying and verifying data…') : 'Prepare ' + stageName[stage] + ' handoff · r' + revision}
      </Button>
      <ErrorBox text={action.error} />
    </>
  )
}

function EnvironmentCard({ stage }: { stage: Environment }) {
  const { db, p, show, go, chooseResources } = useWorkspace()
  const latest = projectHandoffs(db, p.id).find((r) => r.stage === stage)
  const decision = p.championId && selectedBy(db, p.championId)
  const source = stage === 'dev' ? undefined : sourceForStage(db, p, stage)
  const needsEvidence = stage === 'qa' && !!p.championId && !source
  const resources = resourcesFor(p, stage)
  const revision = stage === 'dev' ? decision && decision.revision : latest?.champion.champion_revision
  const modelId = stage === 'dev' ? p.championId : latest?.champion.model_version_id
  const ready =
    source &&
    (!latest ||
      latest.champion.selection.decision_id !== source.decisionId ||
      latest.qaHandoffId !== source.qaId ||
      latest.evaluation?.outcome === 'failed' ||
      (db.mode !== 'demo' && !latest.promotedData) ||
      !sameMapping(resources, latest.resources))
  const Icon = stage === 'dev' ? FlaskConical : stage === 'qa' ? ClipboardCheck : Package
  const status =
    stage === 'dev'
      ? decision
        ? evidenceLabel(decisionKind(decision)) + ' selection'
        : 'Awaiting champion'
      : latest
        ? handoffStatus(latest, db)
        : ready
          ? destinationProblem(db.mode, stage, resources)
            ? 'Configure destination'
            : 'Ready for handoff'
          : 'Waiting'
  const heading = revision
    ? 'Revision ' + revision
    : source
      ? 'Revision ' + byId(db.decisions, source.decisionId).revision
      : stage === 'prod'
        ? 'Awaiting QA'
        : needsEvidence
          ? 'Awaiting verified decision'
          : 'Awaiting selection'
  const model = modelId || source?.modelId
  const description = model
    ? byId(db.models, model).name
    : needsEvidence
      ? 'Revision ' + p.revision + ' selected in Dev'
      : stage === 'qa'
        ? 'Select a Dev champion to prepare QA.'
        : stage === 'prod'
          ? 'Prod opens when the model retrained in QA passes there.'
          : 'Submit a challenger to select a champion.'
  const outcome = latest?.evaluation?.outcome
  const tone = outcome === 'failed' ? 'failed' : outcome === 'passed' ? 'passed' : ''
  return (
    <section className="card stage-card release-stage" aria-label={stageName[stage] + ' stage'}>
      <div className="stage-heading">
        <span className="release-stage-icon">
          <Icon size={17} aria-hidden="true" />
        </span>
        <h2>{stageName[stage]}</h2>
        <button
          className="icon-btn"
          title={'Configure ' + stageName[stage]}
          aria-label={'Configure ' + stageName[stage]}
          onClick={() => {
            chooseResources(stage)
            go('settings')
            focusCloudSettings()
          }}
        >
          <Settings2 size={16} />
        </button>
      </div>
      <div className="stage-identity">
        <span className={'stage-status ' + tone}>{status}</span>
        <h3>{heading}</h3>
        <p>{description}</p>
      </div>
      <div className="stage-actions">
        {stage === 'dev' &&
          (p.championId ? (
            <Button onClick={() => show({ type: 'handoff', id: p.championId! })}>
              Copy Champion Info
            </Button>
          ) : (
            <ModelAction />
          ))}
        {stage !== 'dev' && ready && source && <PrepareHandoff stage={stage} source={source} />}
        {needsEvidence && decision && (
          <>
            <p>QA requires verified held-out scores for this revision.</p>
            <Button onClick={() => show({ type: 'decision', id: decision.id })}>
              View Dev decision
            </Button>
          </>
        )}
        {latest && (
          <Button
            variant={!latest.evaluation && !ready ? 'primary' : 'secondary'}
            onClick={() => show({ type: 'environmentHandoff', id: latest.id })}
          >
            {!latest.evaluation && environmentRunProblem(db, latest)
              ? 'View ' + stageName[stage] + ' handoff'
              : !latest.evaluation
              ? latest.environmentRun
                ? 'Continue ' + stageName[stage] + ' run'
                : 'Train and evaluate in ' + stageName[stage]
              : 'View ' + stageName[stage] + ' handoff'}
          </Button>
        )}
      </div>
      <details className="release-resources">
        <summary>Configured cloud resources</summary>
        <ResourceSummary value={resources} />
      </details>
    </section>
  )
}

export function Environments() {
  const { db, p } = useWorkspace()
  const records = projectHandoffs(db, p.id)
  return (
    <>
      <PageTitle
        title="Promotion"
        subtitle="Each environment repeats the Dev work. Promotion copies the champion’s data in, the same pipeline retrains it there, and the new model is scored on that environment’s held-out patients. The champion rule decides each step: passing QA opens Prod."
      />
      <div className="stage-grid">
        {stages.map((s) => (
          <EnvironmentCard key={s} stage={s} />
        ))}
      </div>
      <section className="card table-card">
        <div className="card-heading">
          <h2>Handoff history</h2>
        </div>
        {records.length ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Environment</th>
                  <th>Champion revision</th>
                  <th>Status</th>
                  <th>Destination</th>
                  <th>Prepared</th>
                </tr>
              </thead>
              <tbody>
                {records.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <RecordLink record={{ type: 'environmentHandoff', id: r.id }}>
                        {stageName[r.stage]} handoff
                      </RecordLink>
                    </td>
                    <td>
                      r{r.champion.champion_revision} ·{' '}
                      {byId(db.models, r.champion.model_version_id).name}
                    </td>
                    <td>{handoffStatus(r, db)}</td>
                    <td>
                      <code>{destinationFor(r).vertex.project_id}</code>
                    </td>
                    <td>
                      {fmtDate(r.createdAt)} · {fmtTime(r.createdAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty
            icon={Package}
            title="No environment handoffs yet"
            message="Prepared QA and Prod handoffs appear here with their champion revision."
          />
        )}
      </section>
    </>
  )
}

interface RunStatus {
  state: string
  failure?: string
  error?: string
  validation?: { score: number; rows: number }
}
const terminal = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED']

function ruleText(policy: { mode: string; threshold: number; label: string }) {
  return policy.mode === 'absolute'
    ? 'beat the current champion by at least ' + policy.threshold.toFixed(3) + ' ' + policy.label
    : 'beat the current champion by at least ' + policy.threshold + '% ' + policy.label
}

function EnvironmentRunPanel({ handoff }: { handoff: EnvironmentHandoff }) {
  const { db, p, notify } = useWorkspace()
  const action = useAction()
  const env = stageName[handoff.stage]
  const run = handoff.environmentRun
  const policy = activePolicy(db, p)
  const [status, setStatus] = useState<RunStatus>()
  const [outcome, setOutcome] = useState<'passed' | 'failed'>('passed')
  const [poll, setPoll] = useState(0)
  useEffect(() => {
    if (db.mode === 'demo' || !run) return
    let stopped = false
    let timer: number | undefined
    const tick = async () => {
      try {
        const response = await fetch('/api/environment/run?handoff=' + encodeURIComponent(handoff.id), {
          headers: { 'X-Model-Lifecycle': 'workspace' },
        })
        const value = await response.json()
        if (stopped) return
        setStatus(response.ok ? value : { state: 'UNKNOWN', error: value.error })
        if (!response.ok || !terminal.includes(value.state)) timer = window.setTimeout(tick, 20000)
      } catch {
        if (!stopped) timer = window.setTimeout(tick, 20000)
      }
    }
    void tick()
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [db.mode, run?.launchId, handoff.id, poll])
  let recipe: ReturnType<typeof stageRecipe> | undefined
  let recipeProblem = ''
  if (db.mode !== 'demo' && !run)
    try {
      recipe = stageRecipe(handoff.champion, activeBinding(handoff.stage))
    } catch (e) {
      recipeProblem = e instanceof Error ? e.message : 'No recipe.'
    }
  const blocked = environmentRunProblem(db, handoff)
  const shown = run?.recipe ?? recipe?.recipe
  async function post(path: 'train' | 'evaluate') {
    const response = await fetch('/api/environment/' + path + '?handoff=' + encodeURIComponent(handoff.id), {
      method: 'POST',
      headers: { 'X-Model-Lifecycle': 'workspace' },
    })
    const value = await response.json()
    if (!response.ok) throw Error(value.error || 'The ' + env + ' request failed.')
    // The server saved the result. Reload the workspace to show it.
    await transaction(() => undefined)
    return value
  }
  const failed = status && ['FAILED', 'CANCELLED', 'EXPIRED'].includes(status.state)
  const succeeded = status?.state === 'SUCCEEDED' && !status.error
  return (
    <section className="stack env-run" aria-label={'Train and evaluate in ' + env}>
      <h3>Train and evaluate in {env}</h3>
      <p className="muted">
        {env} repeats the Dev work in <code>{db.mode === 'demo' ? 'demo-' + handoff.stage : handoff.resources.pipelineProjectId}</code>.
        It retrains the champion
        {shown ? <> with <strong>{shown.name} · {shown.version}</strong></> : null} on {env}’s copy of the data, then
        scores the new model on {env}’s held-out patients. It passes when it is the first {env} champion or
        when it would {ruleText(policy)}. The Dev score is shown for comparison.
      </p>
      {blocked && <Note>{blocked}</Note>}
      {(run?.recipeNote || recipe?.note) && <Note>{run?.recipeNote || recipe?.note}</Note>}
      {recipeProblem && <ErrorBox text={recipeProblem} />}
      {db.mode === 'demo' ? (
        <div className="actions wrap align-end">
          <Field label={env + ' outcome'}>
            <select value={outcome} onChange={(e) => setOutcome(e.target.value as 'passed' | 'failed')}>
              <option value="passed">Passes the champion rule</option>
              <option value="failed">Fails</option>
            </select>
          </Field>
          <Button
            variant="primary"
            disabled={action.busy || !!blocked}
            onClick={() =>
              action.run(async () => {
                await transaction((d) => simulateEnvironment(d, handoff.id, outcome))
                notify('Simulated ' + env + ' run recorded.')
              })
            }
          >
            Simulate {env} run
          </Button>
        </div>
      ) : (
        <ol className="steps-list">
          <li>
            <strong>Train in {env}.</strong>{' '}
            {!run ? (
              <>
                <span className="muted">Starts one billable Vertex pipeline run in {handoff.resources.pipelineProjectId}.</span>
                <div className="actions">
                  <Button
                    variant="primary"
                    disabled={action.busy || !!recipeProblem || !!blocked}
                    onClick={() =>
                      action.run(async () => {
                        await post('train')
                        notify(env + ' training submitted.')
                      })
                    }
                  >
                    {action.busy ? 'Submitting…' : 'Train in ' + env}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <a href={vertexConsole(run.run)} target="_blank" rel="noreferrer">
                  {run.launchId}
                </a>{' '}
                · <span className="muted">{status ? status.state.toLowerCase() : 'checking…'}</span>
                {status?.validation && (
                  <span className="muted">
                    {' '}· validation {policy.label} {status.validation.score.toFixed(4)} on{' '}
                    {status.validation.rows.toLocaleString()} rows
                  </span>
                )}
                {status?.failure && <ErrorBox text={status.failure} />}
                {status?.error && <ErrorBox text={status.error} />}
                {failed && (
                  <div className="actions">
                    <Button
                      disabled={action.busy}
                      onClick={() =>
                        action.run(async () => {
                          await post('train')
                          setPoll((n) => n + 1)
                          notify(env + ' training resubmitted.')
                        })
                      }
                    >
                      Retry training in {env}
                    </Button>
                  </div>
                )}
              </>
            )}
          </li>
          <li>
            <strong>Evaluate in {env}.</strong>{' '}
            <span className="muted">Scores the new model on {env}’s held-out patients and applies the champion rule.</span>
            <div className="actions">
              <Button
                variant="primary"
                disabled={action.busy || !succeeded || !!blocked}
                onClick={() =>
                  action.run(async () => {
                    const value = await post('evaluate')
                    notify(env + ' ' + value.outcome + '.')
                  })
                }
              >
                {action.busy && succeeded ? 'Evaluating…' : 'Evaluate in ' + env}
              </Button>
            </div>
          </li>
        </ol>
      )}
      <ErrorBox text={action.error} />
      <EvaluatorGrant error={action.error} />
    </section>
  )
}

function EnvironmentResult({ handoff }: { handoff: EnvironmentHandoff }) {
  const { db, p } = useWorkspace()
  const e = handoff.evaluation!
  const env = stageName[handoff.stage]
  const label = activePolicy(db, p).label
  const rows: [string, string, number, number][] = [
    ['Trained in ' + env, e.measurement.modelVersion, e.measurement.score, e.measurement.rows],
    ...(e.incumbent
      ? [[env + ' champion', e.incumbent.modelVersion, e.incumbent.score, e.incumbent.rows] as [string, string, number, number]]
      : []),
    ['Dev champion (reference)', e.dev.modelVersion, e.dev.score, e.dev.rows],
  ]
  return (
    <section className="release-evidence" aria-label={env + ' evaluation'}>
      <h3>
        {env} {e.outcome === 'passed' ? 'passed' : 'failed'}
      </h3>
      <p>{e.reason}</p>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Model</th>
              <th>Version</th>
              <th>Held-out {label}</th>
              <th>Patient-days</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([name, version, score, count]) => (
              <tr key={name}>
                <td>{name}</td>
                <td>
                  <code className="version-id">{version}</code>
                </td>
                <td>{score.toFixed(4)}</td>
                <td>{count ? count.toLocaleString() : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {handoff.environmentRun && (
        <p className="muted">
          {env} run{' '}
          {handoff.mode === 'live' ? (
            <a href={vertexConsole(handoff.environmentRun.run)} target="_blank" rel="noreferrer">
              {handoff.environmentRun.launchId}
            </a>
          ) : (
            <code>{handoff.environmentRun.launchId}</code>
          )}{' '}
          · {handoff.environmentRun.recipe.name} · {handoff.environmentRun.recipe.version}
          {e.validation && <> · validation {label} {e.validation.score.toFixed(4)}</>}
        </p>
      )}
    </section>
  )
}

/** What is serving for a released Prod handoff, or how the release workflow reports a deployment. */
function ReleasePanel({ handoff: r, filename }: { handoff: EnvironmentHandoff; filename: string }) {
  const { db, notify } = useWorkspace()
  const action = useAction()
  const { serving, previous } = servingRelease(db, r.projectId)
  const latestProd = projectHandoffs(db, r.projectId).find((h) => h.stage === 'prod')
  if (r.release) {
    const current = serving?.id === r.id
    return (
      <section className="release-evidence" aria-label="Release">
        <h3>{current ? 'Serving in Prod' : 'Released earlier'}</h3>
        <KeyValues
          rows={[
            ['Serving at', r.release.servingRef],
            ['Released', fmtDate(Date.parse(r.release.releasedAt)) + ' · ' + fmtTime(Date.parse(r.release.releasedAt))],
            ['Reported by', r.release.releasedBy],
          ]}
        />
        {current && previous && (
          <p className="muted">
            Replaced r{previous.champion.champion_revision} at <code>{previous.release.servingRef}</code>, released{' '}
            {fmtDate(Date.parse(previous.release.releasedAt))}.{' '}
            <RecordLink record={{ type: 'environmentHandoff', id: previous.id }}>Open that handoff</RecordLink>
          </p>
        )}
        {!current && serving && (
          <Note>
            A newer release is serving.{' '}
            <RecordLink record={{ type: 'environmentHandoff', id: serving.id }}>Open the serving handoff</RecordLink>
          </Note>
        )}
      </section>
    )
  }
  if (latestProd?.id !== r.id)
    return (
      <Note>
        A newer Prod handoff replaced this one, so it cannot be released.{' '}
        {latestProd && (
          <RecordLink record={{ type: 'environmentHandoff', id: latestProd.id }}>Open the latest Prod handoff</RecordLink>
        )}
      </Note>
    )
  if (r.mode === 'demo')
    return (
      <section className="stack" aria-label="Release">
        <Note>This rehearsal is ready to release. Simulate the release workflow reporting a deployment.</Note>
        <div className="actions">
          <Button
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                await transaction((d) => simulateRelease(d, r.id))
                notify('Simulated release recorded.')
              })
            }
          >
            Simulate release
          </Button>
        </div>
        <ErrorBox text={action.error} />
      </section>
    )
  const command = `jq -n --slurpfile handoff ${filename} \\
  '{handoff: $handoff[0], serving_ref: "SERVING_ENDPOINT", released_by: "RELEASE_JOB"}' |
curl -sf -X POST ${location.origin}/api/release/record \\
  -H 'Content-Type: application/json' -H 'X-Model-Lifecycle: workspace' --data-binary @-`
  return (
    <section className="stack" aria-label="Release">
      <Note>
        The model retrained in Prod passed. Download this handoff for the release workflow to deploy the Prod-trained
        model named in its evaluation. After deploying, the workflow reports back so this page shows what is serving.
      </Note>
      <Snippet label="Report the release from the release workflow" code={command} />
    </section>
  )
}

export function EnvironmentHandoffDetail({ id }: { id: string }) {
  const { db, p, notify, show } = useWorkspace()
  const list = projectHandoffs(db, p.id)
  const r = byId(list, id)
  const payload = environmentExport(db, p.id, id)
  const json = JSON.stringify(payload, null, 2)
  const action = useAction()
  const copy = useCopy()
  const [verifiedId, setVerifiedId] = useState('')
  const legacy = r.qaEvidence
  const latestQa = list.find((handoff) => handoff.stage === 'qa')
  const latestProd = list.find((handoff) => handoff.stage === 'prod')
  const supersededQa = r.stage === 'qa' ? latestQa?.id !== id : latestQa?.id !== r.qaHandoffId
  const superseded = supersededQa || (r.stage === 'prod' && latestProd?.id !== id)
  const prodSource = sourceForStage(db, p, 'prod')
  const retrySource =
    !superseded && r.evaluation?.outcome === 'failed' ? sourceForStage(db, p, r.stage) : undefined
  const currentProd =
    latestProd?.qaHandoffId === id && sameMapping(latestProd.resources, resourcesFor(p, 'prod'))
      ? latestProd
      : undefined
  const revision = r.champion.champion_revision
  const filename = p.id + '-' + r.stage + '-r' + revision + '-' + r.id + '.json'
  return (
    <div className="stack">
      <div className="handoff-summary">
        <span className="champion-label">
          <Package size={15} />
          {stageName[r.stage]} handoff
        </span>
        <h3>
          {byId(db.models, r.champion.model_version_id).name} · r{revision}
        </h3>
        <p>
          {handoffStatus(r, db)} · {fmtDate(r.createdAt)} · {fmtTime(r.createdAt)}
        </p>
      </div>
      {r.promotedData && <KeyValues rows={[
        ['Promoted snapshot', r.promotedData.dataset.uri + '#' + r.promotedData.dataset.generation],
        ['Promoted split', r.promotedData.split.uri + '#' + r.promotedData.split.generation],
      ]} />}
      {r.mode === 'live' && !r.promotedData && (
        <Note>This historical handoff predates data promotion. Prepare a new QA handoff to verify the snapshot and split.</Note>
      )}
      {r.mode === 'demo' && (
        <p className="muted">Local rehearsal · {payload.destination.vertex.project_id}</p>
      )}
      {supersededQa && latestQa && (
        <Note>
          A newer QA handoff is active.{' '}
          <RecordLink record={{ type: 'environmentHandoff', id: latestQa.id }}>
            Open current QA handoff
          </RecordLink>
        </Note>
      )}
      {!superseded && (r.mode === 'demo' || r.promotedData) && !r.evaluation && (
        <EnvironmentRunPanel key={id} handoff={r} />
      )}
      {r.evaluation && <EnvironmentResult handoff={r} />}
      {legacy && (
        <section className="release-evidence">
          <h3>Earlier QA check</h3>
          <p className="muted">
            Recorded by the retired QA validator, which re-scored the Dev model instead of retraining in QA. It no
            longer unlocks Prod: train and evaluate in QA above.
          </p>
          <KeyValues
            rows={[
              ['Result', legacy.outcome === 'passed' ? 'Passed' : 'Failed'],
              ['Run or report', legacy.reference],
              ...(legacy.notes ? [['Notes', legacy.notes] as [string, string]] : []),
            ]}
          />
        </section>
      )}
      {r.qaHandoffId && (
        <RecordLink record={{ type: 'environmentHandoff', id: r.qaHandoffId }}>View QA handoff</RecordLink>
      )}
      {r.stage === 'qa' && prodSource?.qaId === id && (
        <div className="stage-actions">
          {currentProd ? (
            <Button onClick={() => show({ type: 'environmentHandoff', id: currentProd.id })}>
              View Prod handoff
            </Button>
          ) : (
            <PrepareHandoff stage="prod" source={prodSource} />
          )}
        </div>
      )}
      {retrySource && (
        <section className="stage-actions">
          <h3>Retry {stageName[r.stage]}</h3>
          <p>
            Prepare a new {stageName[r.stage]} handoff and train again. The failed result stays in history.
          </p>
          <PrepareHandoff stage={r.stage} source={retrySource} />
        </section>
      )}
      {r.stage === 'prod' && r.evaluation?.outcome === 'passed' && <ReleasePanel handoff={r} filename={filename} />}
      <div className="actions wrap">
        <Button
          variant={r.stage === 'prod' && r.evaluation?.outcome === 'passed' ? 'primary' : 'secondary'}
          icon={Download}
          onClick={() =>
            action.run(() => {
              downloadJson(json, filename)
              notify('Environment handoff download started.')
            })
          }
        >
          Download handoff
        </Button>
        <Button icon={Copy} onClick={() => action.run(() => copy(json, 'Environment JSON'))}>
          Copy handoff JSON
        </Button>
        {r.stage === 'prod' && r.mode === 'live' && !superseded && r.evaluation?.outcome === 'passed' && (
          <Button
            icon={ClipboardCheck}
            disabled={action.busy}
            onClick={() =>
              action.run(async () => {
                setVerifiedId('')
                const response = await fetch('/api/release/verify', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-Model-Lifecycle': 'workspace' },
                  body: json,
                })
                const data = await response.json()
                if (!response.ok || data.verified !== true || data.handoff !== id)
                  throw Error(data.error || 'The release workflow could not verify this handoff.')
                setVerifiedId(id)
              })
            }
          >
            {action.busy ? 'Checking…' : 'Verify release handoff'}
          </Button>
        )}
      </div>
      {verifiedId === id && !superseded && (
        <p role="status">Release handoff matches the QA and Prod evaluations for revision {revision}.</p>
      )}
      <ErrorBox text={action.error} />
      <details>
        <summary>Pinned artifacts and destination</summary>
        <KeyValues
          rows={[
            [
              'Selection decision',
              <RecordLink record={{ type: 'decision', id: r.champion.selection.decision_id }}>
                {r.champion.selection.decision_id}
              </RecordLink>,
            ],
            ['Source manifest', <code>{r.champion.artifacts.manifest_uri}</code>],
            ['Source generation', <code>{r.champion.artifacts.manifest_generation}</code>],
            ['Destination pipeline project', payload.destination.vertex.project_id],
            ['Region', payload.destination.vertex.region],
            ['Planned destination', <code>{payload.destination.artifact_store.planned_prefix}</code>],
            ['Input data', <code>{payload.destination.input_data.bucket_uri}</code>],
          ]}
        />
      </details>
      <details>
        <summary>
          <FileJson size={15} /> Handoff JSON
        </summary>
        <pre tabIndex={0}>{json}</pre>
      </details>
    </div>
  )
}
