import { useEffect, useState } from 'react'
import {
  Archive,
  Box,
  Check,
  Circle,
  Copy,
  Download,
  ExternalLink,
  FlaskConical,
  RotateCw,
  ScanLine,
  ShieldCheck,
} from 'lucide-react'
import {
  Button,
  downloadJson,
  ErrorBox,
  fmtDate,
  fmtTime,
  PageTitle,
  useAction,
  useCopy,
} from '../components/ui'
import { InferenceCard } from './InferenceCard'
import { ModelAction } from '../components/ModelAction'
import { RecordLink } from '../components/RecordLink'
import { useWorkspace } from '../components/workspace'
import { releaseModels } from '../domain/releases'
import { workspaceUrl } from '../domain/store'
import type { Model } from '../domain/types'
import { referenceMeasurement, type VerificationState } from '../domain/verification'
import { vertexConsole } from '../domain/vertex'

const headers = { 'X-Model-Lifecycle': 'workspace' }

export function RunEvidence({ model, reference, linkToModel = false }: { model?: Model; reference?: string; linkToModel?: boolean }) {
  const { p } = useWorkspace()
  const [state, setState] = useState<VerificationState>({})
  const [networkError, setNetworkError] = useState('')
  const [checking, setChecking] = useState(false)
  const copy = useCopy()
  const clipboard = useAction()
  const params = new URLSearchParams({ project: p.id })
  if (model) params.set('model', model.id)
  const url = '/api/model-verification?' + params
  const selected = !!(model || reference)
  const busy = checking || !!state.running

  useEffect(() => {
    if (!selected || checking) return
    const controller = new AbortController()
    let timer: number
    async function refresh() {
      let interval = 30000
      try {
        const response = await fetch(url, { headers, signal: controller.signal })
        const data: VerificationState = await response.json()
        if (!response.ok) throw Error(data.error || 'Could not read verification status.')
        if (controller.signal.aborted) return
        setState(data)
        setNetworkError('')
        if (data.running) interval = 2000
      } catch (error) {
        if (!controller.signal.aborted) setNetworkError(String(error))
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, interval)
      }
    }
    void refresh()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [url, selected, checking])

  async function checkRun() {
    setChecking(true)
    setNetworkError('')
    try {
      const response = await fetch(url, { method: 'POST', headers })
      const data: VerificationState = await response.json()
      if (!response.ok) throw Error(data.error || 'Verification request failed.')
      setState(data)
    } catch (error) {
      setNetworkError(String(error))
    } finally {
      setChecking(false)
    }
  }

  const result = busy || networkError ? undefined : state.result
  const measured = state.record?.measurement
  const run = vertexConsole(state.run ?? model?.vertexSource?.run ?? '')
  const steps = [
    {
      label: 'Trained',
      icon: FlaskConical,
      text: result
        ? result.training_rows.toLocaleString() + ' training rows'
        : model?.vertexSource
          ? 'Vertex run recorded'
          : 'Awaiting replay',
    },
    {
      label: 'Saved',
      icon: Archive,
      text: result
        ? '5 artifact checksums matched'
        : model?.artifacts.manifest_generation
          ? 'Bundle generation recorded'
          : 'Awaiting replay',
    },
    {
      label: 'Reloaded',
      icon: Box,
      text: result ? 'Refit matched the saved model' : 'Awaiting replay',
    },
    {
      label: 'Predicted',
      icon: ScanLine,
      text: result
        ? result.held_out_rows.toLocaleString() + ' held-out predictions'
        : 'Awaiting replay',
    },
  ]
  const command = 'uv run vertex/verify_roundtrip.py ' + (reference ?? 'model-measurement.json')
  return (
    <section className="card verification-card" aria-label="Model replay">
      <div className="verification-heading">
        <div>
          <h2>
            <ShieldCheck size={19} aria-hidden="true" /> Model replay
          </h2>
          <p role="status">
            {busy
              ? 'Checking the Vertex run and replaying predictions…'
              : networkError
                ? 'Verification status unavailable'
                : state.error
                  ? 'Last check failed'
                  : result
                    ? 'Replay passed'
                    : selected && !state.record && !state.reason
                      ? 'Reading verification record…'
                      : selected
                        ? 'No completed replay for this selection'
                        : 'Awaiting a model run'}
            {state.checkedAt &&
              !busy &&
              !networkError &&
              ' · ' + fmtDate(state.checkedAt, true) + ' · ' + fmtTime(state.checkedAt)}
          </p>
        </div>
        {state.record && (
          <Button small icon={RotateCw} disabled={busy} onClick={checkRun}>
            {busy ? 'Checking…' : state.checkedAt ? 'Run again' : 'Run check'}
          </Button>
        )}
      </div>
      {measured && (
        <div className="recorded-measurement">
          <span>Recorded held-out {measured.metric === 'roc_auc' ? 'ROC AUC' : measured.metric}</span>
          <strong title={String(measured.score)}>{measured.score.toFixed(4)}</strong>
          <span>{measured.rows.toLocaleString()} rows · {measured.scoringId}</span>
        </div>
      )}
      <ol className="verification-steps">
        {steps.map(({ label, icon: Icon, text }) => (
          <li key={label} className={result ? 'passed' : ''}>
            <Icon size={20} strokeWidth={1.6} aria-hidden="true" />
            <strong>{label}</strong>
            <span>
              {result ? <Check size={13} /> : <Circle size={9} />}
              {text}
            </span>
          </li>
        ))}
      </ol>
      <ErrorBox text={networkError || state.error || ''} />
      {state.reason && <p>{state.reason}</p>}
      {!selected && <ModelAction />}
      {run && (
        <a className="verification-run" href={run} target="_blank" rel="noreferrer">
          Open training run in Vertex <ExternalLink size={13} />
        </a>
      )}
      {model && linkToModel && (
        <RecordLink record={{ type: 'release', id: model.id }}>Inspect challenger</RecordLink>
      )}
      {result && (
        <>
          <div className="verification-metric">
            <strong>{result.roc_auc.toFixed(4)}</strong> ROC AUC
            <span>
              {result.held_out_patients} held-out patients · zero patients shared with training
            </span>
          </div>
          <details>
            <summary>Sample prediction</summary>
            <dl className="verification-features">
              {Object.entries(result.first_prediction.features).map(([key, value]) => (
                <div key={key}>
                  <dt>{key}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
              <div>
                <dt>Risk score</dt>
                <dd>{result.first_prediction.risk_score.toFixed(4)}</dd>
              </div>
            </dl>
          </details>
          <details>
            <summary>Artifact locations and checksums</summary>
            {Object.entries({
              'Training input': result.training_input,
              'Model bundle': result.bundle,
              'Saved model': result.model,
              'Evaluation report': result.measurement,
            }).map(([label, pin]) => (
              <div key={label} className="verification-pin">
                <strong>{label}</strong>
                <code>{pin.uri}</code>
                <small>Generation {pin.generation}</small>
                <small>
                  SHA-256 <code>{pin.sha256}</code>
                </small>
              </div>
            ))}
          </details>
        </>
      )}
      {state.record && (
        <details>
          <summary>Run from the terminal</summary>
          <p>
            {reference
              ? 'Run from the app directory with Google Cloud read access.'
              : 'Save the measurement file in the app directory and run the command there with Google Cloud read access.'}
          </p>
          <pre>{command}</pre>
          <div className="actions wrap">
            {!reference && (
              <Button
                small
                icon={Download}
                onClick={() =>
                  downloadJson(JSON.stringify(state.record, null, 2), 'model-measurement.json')
                }
              >
                Download measurement
              </Button>
            )}
            <Button small icon={Copy} onClick={() => clipboard.run(() => copy(command, 'Command'))}>
              Copy command
            </Button>
          </div>
          <ErrorBox text={clipboard.error} />
        </details>
      )}
    </section>
  )
}

export function Verification({ run, select }: { run?: string; select: (run: string) => void }) {
  const { p, db } = useWorkspace()
  const models = releaseModels(db, p.id).toSorted((a, b) => b.createdAt - a.createdAt)
  const reference = referenceMeasurement(p.id)
  const selected = run || models[0]?.id || 'reference'
  const model = models.find((m) => m.id === selected)
  const historical = selected === 'reference' ? reference : undefined
  const snapshotCount = db.datasets.filter((d) => d.projectId === p.id).length
  const splits = db.assignments.filter((a) => a.projectId === p.id).length
  const revision = db.jobs
    .filter((j) => j.modelId === model?.id)
    .map((j) => j.measurement?.proof?.report.sha256)
    .join('/')
  return (
    <>
      <PageTitle title="Model verification" subtitle="Replay a saved run to check that its files and predictions match the original measurement.">
        <a className="btn secondary" href={'#/' + encodeURIComponent(p.id) + '/models'}>Back to models</a>
      </PageTitle>
      {db.mode === 'demo' ? (
        <p>
          Cloud verification is available in the <a href={workspaceUrl('live')}>live workspace</a>.
        </p>
      ) : (
        <>
          <section className="card verification-context" aria-label="Workspace inventory">
            <div>
              <h2>Current workspace</h2>
              <p>
                {snapshotCount} registered {snapshotCount === 1 ? 'snapshot' : 'snapshots'} ·{' '}
                {splits} saved {splits === 1 ? 'split' : 'splits'} · {models.length}{' '}
                {models.length === 1 ? 'model' : 'models'}
              </p>
            </div>
            {(models.length > 0 || reference) && (
              <label>
                Run to verify
                <select value={selected} onChange={(e) => select(e.target.value)}>
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name} · {m.id}
                      {m.id === p.championId ? ' · Champion' : ''}
                    </option>
                  ))}
                  {reference && (
                    <option value="reference">
                      Reference run · {p.horizon}-day hospitalization
                    </option>
                  )}
                </select>
              </label>
            )}
          </section>
          <p className="verification-source">
            {historical
              ? 'Showing an earlier Dev run from the saved measurement record.'
              : 'Each new built-in Dev evaluation starts a local replay of the measured model.'}
          </p>
          {run && !model && !historical ? (
            <ErrorBox text="This verification run is unavailable for the selected project." />
          ) : (
            <RunEvidence key={selected + revision} model={model} reference={historical} linkToModel />
          )}
          {p.id === 'hospitalization-60d' && <InferenceCard />}
        </>
      )}
    </>
  )
}
