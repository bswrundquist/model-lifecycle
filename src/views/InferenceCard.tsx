import { useEffect, useState } from 'react'
import { Database, ExternalLink, Play, RotateCw } from 'lucide-react'
import { Button, ErrorBox } from '../components/ui'
import type { InferenceState } from '../domain/inference'

async function request(
  method: 'GET' | 'POST',
  signal?: AbortSignal,
  inspect = false,
): Promise<InferenceState> {
  const response = await fetch('/api/dev-inference/60d' + (inspect ? '?inspect=1' : ''), {
    method,
    signal,
    headers: { 'X-Model-Lifecycle': 'workspace' },
  })
  const data = await response.json()
  if (!response.ok) throw Error(data.error || 'Could not read the Dev deployment.')
  return data
}

export function InferenceCard() {
  const [state, setState] = useState<InferenceState>()
  const [error, setError] = useState('')
  const [launching, setLaunching] = useState(false)
  const [checking, setChecking] = useState(true)
  const [refreshIndex, setRefreshIndex] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    let timer: number | undefined
    async function refresh() {
      if (document.hidden) return
      document.removeEventListener('visibilitychange', refresh)
      clearTimeout(timer)
      setChecking(true)
      try {
        const current = await request('GET', controller.signal, refreshIndex > 0)
        if (controller.signal.aborted) return
        setState(current)
        setError('')
        if (current.status === 'running') {
          timer = window.setTimeout(() => {
            if (document.hidden) document.addEventListener('visibilitychange', refresh)
            else void refresh()
          }, 3000)
        }
      } catch (e) {
        if (!controller.signal.aborted)
          setError(e instanceof Error ? e.message : 'Could not read the Dev deployment.')
      } finally {
        if (!controller.signal.aborted) setChecking(false)
      }
    }
    if (document.hidden) document.addEventListener('visibilitychange', refresh)
    else void refresh()
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [refreshIndex])
  async function replay() {
    setLaunching(true)
    try {
      setState(await request('POST'))
      setError('')
      setRefreshIndex((value) => value + 1)
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : 'The replay request could not be confirmed. Refresh its status.',
      )
    } finally {
      setLaunching(false)
    }
  }
  const proof = !error && state?.status === 'verified' ? state.receipt : undefined
  return (
    <section className="card verification-card inference-card" aria-label="Dev batch inference">
      <div className="verification-heading">
        <div>
          <h2>
            <Database size={19} /> Batch inference
          </h2>
          <p>60-day reference model{state?.project ? ' · ' + state.project : ' · Dev'}</p>
        </div>
        <div className="actions wrap">
          <Button
            small
            icon={RotateCw}
            disabled={checking || launching}
            onClick={() => setRefreshIndex((value) => value + 1)}
          >
            {state?.status === 'reference' ? 'Check previous execution' : 'Refresh status'}
          </Button>
          <Button
            small
            icon={Play}
            onClick={replay}
            disabled={
              !state ||
              !!state.replayBlocked ||
              !!error ||
              launching ||
              checking ||
              state.status === 'running'
            }
          >
            {launching || state?.status === 'running' ? 'Scoring…' : 'Replay this snapshot'}
          </Button>
        </div>
      </div>
      {state?.replayBlocked && <p>{state.replayBlocked}</p>}
      <ErrorBox text={error || ''} />
      {!error && (
        <p role="status">
          {launching
            ? 'Starting Cloud Run execution…'
            : !state
              ? 'Reading Cloud Run execution…'
              : {
                  ready: 'Awaiting first run',
                  reference: 'Recorded reference deployment',
                  running: 'Cloud Run execution in progress',
                  verified: 'Output verified in BigQuery',
                  failed: 'Execution failed verification',
                }[state.status]}
        </p>
      )}
      {state && !error && (
        <>
          <dl className="inference-facts">
            <div>
              <dt>Model version</dt>
              <dd>{state.version.slice(0, 20)}</dd>
            </div>
            <div>
              <dt>Feature snapshot</dt>
              <dd>{state.day}</dd>
            </div>
            <div>
              <dt>Verified patient-days</dt>
              <dd>
                {proof
                  ? proof.persisted + ' / ' + state.expected
                  : state.status === 'reference'
                    ? 'Unchecked'
                    : 'Pending'}
              </dd>
            </div>
          </dl>
          {proof && (
            <p>
              {proof.inserted} rows added · {proof.duplicates} duplicates · Known score reproduced
            </p>
          )}
          {state.finished && <p>Finished {new Date(state.finished).toLocaleString()}</p>}
          <ErrorBox
            text={state.status === 'failed' ? state.detail || 'Inspect the execution logs.' : ''}
          />
          <div className="actions wrap">
            {state.executionUrl && (
              <a className="verification-run" target="_blank" rel="noreferrer" href={state.executionUrl}>
                Open cloud execution <ExternalLink size={13} />
              </a>
            )}
            <a className="verification-run" target="_blank" rel="noreferrer" href={state.tableUrl}>
              Inspect predictions <ExternalLink size={13} />
            </a>
          </div>
          {proof && (
            <details>
              <summary>Deployment evidence</summary>
              <div className="verification-pin">
                <strong>Worker image</strong>
                <code>{state.image}</code>
                <strong>Model version</strong>
                <code>{state.version}</code>
                <strong>Output checksum</strong>
                <code>{proof.sha256}</code>
                <strong>Original write</strong>
                <code>{proof.writer}</code>
                <strong>Known risk score</strong>
                <code>{proof.knownScore}</code>
              </div>
            </details>
          )}
        </>
      )}
    </section>
  )
}
