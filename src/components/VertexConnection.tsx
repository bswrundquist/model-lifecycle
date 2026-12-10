import { useEffect, useState } from 'react'
import { Badge, Button, ErrorBox } from './ui'
import { RecordLink } from './RecordLink'
import { useWorkspace } from './workspace'
import { activeBinding, matchesBinding } from '../domain/bindings'
import { TrainingReview } from './TrainingReview'
import { TrainingResultExample } from './TrainingResultExample'
import { pollWhileVisible } from './pollWhileVisible'
import { resourcesFor } from '../domain/cloud'
import { loadBundledReceipt, registerReceipt, validateReceipt } from '../domain/published'
import { submitChallenger } from '../domain/releases'
import { transaction } from '../domain/store'
import type { Project } from '../domain/types'
import { vertexConsole, type VertexFeed } from '../domain/vertex'

interface ConnectionState {
  feed?: VertexFeed
  error?: string
  loading: boolean
}

export function useVertexFeed(project: Project, ready: boolean) {
  const resources = resourcesFor(project, 'dev'),
    binding = activeBinding('dev')
  const { pipelineProjectId, region } = resources
  const connected = matchesBinding(resources, binding)
  const [state, setState] = useState<ConnectionState>({ loading: false })
  const [refreshedAt, setRefreshedAt] = useState(0)
  useEffect(() => {
    const delivered = new Set<string>()
    let bundled: ReturnType<typeof validateReceipt> | undefined
    if (!connected || !Object.hasOwn(binding.horizons, project.id) || !ready || !pipelineProjectId || !region) {
      setState({ loading: false })
      return
    }
    setState((previous) => {
      const feed = previous.feed
      return feed?.connection.modelProject === project.id &&
        feed.connection.binding === binding.revision &&
        feed.connection.project === pipelineProjectId
        ? { feed, loading: true }
        : { loading: true }
    })
    return pollWhileVisible(
      async (signal) => {
        const response = await fetch(
          '/api/vertex/challengers?project=' + encodeURIComponent(project.id),
          {
            headers: { 'X-Model-Lifecycle': 'workspace' },
            signal,
            cache: 'no-store',
          },
        )
        if (!response.headers.get('content-type')?.includes('application/json'))
          throw Error('Run the local workspace server to connect to Vertex.')
        if (!response.ok)
          throw Error((await response.json()).error || 'Unable to read Vertex runs.')
        const feed: VertexFeed = await response.json()
        const config = feed.connection
        if (
          config.binding !== binding.revision ||
          config.modelProject !== project.id ||
          config.project !== pipelineProjectId ||
          config.region !== region
        ) {
          if (!signal.aborted)
            setState({
              loading: false,
              error: 'The Dev connection changed. Refresh the workspace.',
            })
          return 90000
        }
        for (const row of feed.runs) {
          if (signal.aborted) return
          const { source, report } = row
          if (row.state !== 'SUCCEEDED' || !source || !report) continue
          const key = JSON.stringify(source)
          if (delivered.has(key)) continue
          try {
            const training = report.training_data
            if (
              training?.dataset_version_id.startsWith('gcs-dataset-') &&
              !bundled &&
              Object.hasOwn(binding.horizons, project.id)
            ) {
              // Other snapshots can arrive ahead of their registration receipt.
              try {
                bundled = validateReceipt(await loadBundledReceipt(project.id), project)
              } catch {
                /* Preserve the nomination with unresolved lineage. */
              }
            }
            await transaction((db) => {
              const p = db.projects.find((p) => p.id === config.modelProject)
              if (
                signal.aborted ||
                !p ||
                resourcesFor(p, 'dev').pipelineProjectId !== config.project ||
                resourcesFor(p, 'dev').region !== config.region
              )
                return
              if (
                bundled &&
                training?.dataset_version_id === 'gcs-dataset-' + bundled.dataset.sha256 &&
                bundled.assignments.some(
                  (a) => training.split_version_id === 'gcs-split-' + a.id,
                ) &&
                !db.assignments.some((a) => a.id === training.split_version_id)
              )
                registerReceipt(db, p, bundled)
              submitChallenger(db, p.id, report, Date.now(), source)
            })
            delivered.add(key)
          } catch (e) {
            row.error =
              e instanceof Error ? e.message : 'Registration failed. Check this run’s report.'
          }
        }
        if (!signal.aborted) setState({ loading: false, feed })
        const active = feed.runs.some(
          (run) => !['SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED'].includes(run.state),
        )
        if (active || feed.runs.some((run) => run.error)) return 30000
        return Date.now() - refreshedAt < 60000 ? 15000 : 90000
      },
      (error) => {
        setState((old) => ({
          ...old,
          loading: false,
          error: error instanceof Error ? error.message : 'Unable to read Vertex runs.',
        }))
      },
    )
  }, [project.id, pipelineProjectId, region, refreshedAt, ready, connected])
  return { ...state, refresh: () => setRefreshedAt(Date.now()) }
}

export function VertexConnectionPanel({ state, recipe }: { state: ReturnType<typeof useVertexFeed>; recipe?: string }) {
  const { feed, error, loading, refresh } = state
  const { db, p } = useWorkspace()
  const [showAll, setShowAll] = useState(false)
  if (db.mode === 'demo') return null
  const runs = [...(feed?.runs ?? [])].reverse()
  return (
    <div className="stack vertex-workspace">
      <section className="card vertex-feed stack">
        <div>
          <h2>Train in Dev</h2>
          <small>Vertex AI Pipelines · {activeBinding('dev').region}</small>
        </div>
        <TrainingReview key={JSON.stringify([p.id, recipe])} recipe={recipe} refreshRuns={refresh} />
      </section>
      <section className="card form-card stack" aria-label="Vertex run history">
        <div className="between wrap">
          <div>
            <h2>Pipeline runs</h2>
            {feed && (
              <small>
                Dev · {feed.connection.project}
                {feed.checkedAt && ' · Checked ' + new Date(feed.checkedAt).toLocaleTimeString()}
              </small>
            )}
          </div>
          <Button small disabled={loading} onClick={refresh}>
            {loading ? 'Checking Vertex…' : 'Refresh runs'}
          </Button>
        </div>
        <ErrorBox text={error} />
        {feed && !runs.length && (
          <p className="muted">Training runs will appear here after submission.</p>
        )}
        {(showAll ? runs : runs.slice(0, 5)).map((run) => {
          const model = db.models.find(
            (m) => m.projectId === p.id && m.vertexSource?.run === run.name,
          )
          const status = run.error
            ? 'Output needs attention'
            : run.source && model
              ? 'Challenger received'
              : run.state === 'INGESTING' ? 'Awaiting GCS ingestion' : run.state.toLowerCase()
          return (
            <div key={run.name} className="vertex-run">
              <div>
                {model ? (
                  <RecordLink record={{ type: 'release', id: model.id }}>{model.name}</RecordLink>
                ) : (
                  <strong>{run.displayName || 'Dev training run'}</strong>
                )}
                <p className="muted">
                  {run.createdAt && (
                    <>
                      <time dateTime={run.createdAt}>
                        {new Date(run.createdAt).toLocaleString()}
                      </time>{' '}
                      ·{' '}
                    </>
                  )}
                  <a
                    href={vertexConsole(run.name)}
                    target="_blank"
                    rel="noreferrer"
                    title={run.name}
                  >
                    {run.name.split('/').at(-1)}
                  </a>
                </p>
                {run.trainingMetrics && (
                  <p>
                    {run.trainingMetrics.rows.toLocaleString()} training rows
                    {' · '}
                    {run.trainingMetrics.positives.toLocaleString()} positives
                  </p>
                )}
                {run.validation && (
                  <p>
                    Validation ROC AUC <strong>{run.validation.score.toFixed(5)}</strong>
                    {' · '}
                    {run.validation.rows.toLocaleString()} validation rows
                  </p>
                )}
              </div>
              <span>
                <Badge value={status} />
              </span>
              {(run.error || run.failure) && <small>{run.error || run.failure}</small>}
            </div>
          )
        })}
        {runs.length > 5 && (
          <div>
            <Button small aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
              {showAll ? 'Show recent runs' : 'Show all ' + runs.length + ' runs'}
            </Button>
          </div>
        )}
        {feed && (
          <details>
            <summary>Training pipeline connection</summary>
            <p>
              Dev runner <code>{feed.connection.runner}</code>
            </p>
            <p>
              Pipeline root <code>{feed.connection.root}</code>
            </p>
            <p>
              External jobs use the label <code>ml_project={feed.connection.modelProject}</code> and
              publish a <code>challenger</code> artifact with its SHA-256.
            </p>
          </details>
        )}
      </section>
      <TrainingResultExample />
    </div>
  )
}
