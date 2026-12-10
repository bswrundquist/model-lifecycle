import { useState } from 'react'
import { EvaluatorGrant } from './EvaluatorGrant'
import { Button, ErrorBox, Field } from './ui'
import { useWorkspace } from './workspace'
import { PipelineRequestError, pipelineRequest, usePipelineCatalog } from './usePipelineCatalog'
import { devBinding } from '../domain/bindings'
import { predictionQuestion } from '../domain/families'
import {
  recipeName,
  reviewedSplit,
  trainSchema,
  type PipelineCapability,
  type TrainingRequest,
} from '../domain/pipelines'
import { vertexConsole } from '../domain/vertex'
import { useAction } from './ui'
import { ExplorationForm } from '../views/LiveExplorations'

function storedRequests(key: string): TrainingRequest[] {
  try {
    return trainSchema.array().parse(JSON.parse(sessionStorage.getItem(key) || '[]'))
  } catch {
    return []
  }
}
function sameFit(first: TrainingRequest, second: Omit<TrainingRequest, 'id'>): boolean {
  return (
    first.version === second.version &&
    first.project === second.project &&
    first.binding === second.binding &&
    first.input === second.input &&
    first.policy === second.policy &&
    first.revision === second.revision &&
    first.split === second.split &&
    first.dataset === second.dataset
  )
}
function earlierRuns(project: string): string[] {
  const prefix = 'model-lifecycle.live.train.'
  return Object.keys(sessionStorage).flatMap((key) => {
    if (!key.startsWith(prefix)) return []
    const [binding, model] = key.slice(prefix.length).split('.')
    const route = devBinding(binding),
      id = sessionStorage.getItem(key)
    return route && model === project && id && /^ml-ui-[0-9a-f-]{36}$/.test(id)
      ? [`projects/${route.number}/locations/${route.region}/pipelineJobs/${id}`]
      : []
  })
}
function EvaluatorAccess({ binding }: { binding: string }) {
  const action = useAction()
  const [confirmed, setConfirmed] = useState('')
  return (
    <div>
      <Button
        small
        disabled={action.busy}
        onClick={() =>
          action.run(async () => {
            setConfirmed('')
            const result = await pipelineRequest<{ binding: string; evaluator: string | null }>(
              '/api/vertex/evaluator-access',
              undefined,
              'POST',
            )
            if (result.binding !== binding)
              throw Error('The Dev binding changed. Refresh training details.')
            setConfirmed(
              'Credential refresh succeeded for ' +
                (result.evaluator ?? 'the default Dev evaluator') +
                '.',
            )
          })
        }
      >
        {action.busy ? 'Checking evaluator access…' : 'Check evaluator access'}
      </Button>
      {confirmed && <p role="status">{confirmed}</p>}
      <ErrorBox text={action.error} />
      <EvaluatorGrant error={action.error} />
    </div>
  )
}
export function TrainingReview({ refreshRuns, recipe }: { refreshRuns: () => void; recipe?: string }) {
  const { db, p, go, show } = useWorkspace(),
    action = useAction()
  const { data, base, error, refresh } = usePipelineCatalog()
  const key = 'model-lifecycle.pending-launches.' + p.id
  const [localPending, setPending] = useState(() => storedRequests(key))
  const pending = Array.from(
    new Map(
      [...(data?.reservations ?? []), ...localPending].map((request) => [request.id, request]),
    ).values(),
  )
  const [override, choose] = useState<string | undefined>(recipe)
  const [last, setLast] = useState<{ id: string; run?: string }>()
  const reviewAll = new URLSearchParams(location.hash.split('?')[1]).get('compare') === 'all'
  const [explore, setExplore] = useState(false)
  const entries = data?.entries?.filter((v) => v.status === 'enabled') ?? []
  const baseline = entries.find((v) => v.source === 'Built-in')
  const recipes = entries.filter((v) => v.source !== 'Built-in')
  const hasSampler = recipes.some((v) => v.family !== 'nearest-centroid')
  const sampler = hasSampler && override === 'sampler'
  const choices = hasSampler ? recipes : entries
  const order = ['random-forest', 'catboost', 'xgboost', 'nearest-centroid']
  const saved = entries.find((v) => v.id === data?.defaultId)
  const lost = Boolean(data?.defaultId && !saved)
  const selected = entries.find(
    (v) => v.id === (override ?? saved?.id ?? (!lost && entries.length === 1 ? entries[0].id : '')),
  )
  const reason = base.reason || data?.reason
  const audit = base.assignment?.publishedAudit
  function remember(requests: TrainingRequest[]) {
    sessionStorage.setItem(key, JSON.stringify(requests))
    setPending(requests)
  }
  async function launch(request: TrainingRequest, recovery: boolean) {
    if (!recovery) {
      const latest = await pipelineRequest<PipelineCapability>(
        '/api/vertex/capability?project=' + encodeURIComponent(p.id),
      )
      if (
        !latest.ready ||
        !latest.entries?.some((v) => v.id === request.version && v.status === 'enabled') ||
        JSON.stringify(reviewedSplit(latest, p.id)) !== JSON.stringify(reviewedSplit(base, p.id))
      ) {
        refresh()
        throw Error(latest.reason || 'The training context changed. Review the selection again.')
      }
      // Another tab may already have reserved the reviewed fit. Reuse its Vertex job ID.
      request = latest.reservations?.find((r) => sameFit(r, request)) ?? request
      remember([...storedRequests(key).filter((r) => r.id !== request.id), request])
    }
    const query = new URLSearchParams({ ...request, revision: String(request.revision) })
    const result = await pipelineRequest<{ id: string; run?: string; binding: string }>(
      '/api/vertex/train?' + query,
      undefined,
      'POST',
    ).catch((error: unknown) => {
      if (error instanceof PipelineRequestError && [400, 409, 422].includes(error.status)) {
        remember(storedRequests(key).filter((r) => r.id !== request.id))
        refresh()
      }
      throw error
    })
    if (result.id !== request.id || result.binding !== request.binding)
      throw Error('The acknowledgement identifies another launch.')
    remember(storedRequests(key).filter((r) => r.id !== request.id))
    setLast(result)
    choose(undefined)
    refresh()
    refreshRuns()
  }
  return (
    <div className="stack">
      {earlierRuns(p.id).map((run) => (
        <p key={run}>
          Earlier submission ·{' '}
          <a href={vertexConsole(run)} target="_blank" rel="noreferrer">
            {run.split('/').at(-1)}
          </a>
        </p>
      ))}
      {pending.length > 0 && (
        <p>
          A request is awaiting confirmation. Recovery reuses the original job ID and can start the
          reserved fit if it never reached Vertex.
        </p>
      )}
      {pending.map((r) => (
        <div key={r.id} className="actions wrap">
          <strong>
            {data?.entries.find((entry) => entry.id === r.version)?.name ?? r.version}
          </strong>
          <code>{r.id}</code>
          <Button small disabled={action.busy} onClick={() => action.run(() => launch(r, true))}>
            Recover submission
          </Button>
        </div>
      ))}
      {reason ? (
        <div>
          {selected && <p><strong>{recipeName(selected)}</strong> · {selected.version}</p>}
          <p>{reason}</p>
          <div className="actions wrap">
            {(base.nextStep === 'register' || base.nextStep === 'split') && (
              <Button variant="primary" onClick={() => show(base.boundSplit
                ? { type: 'split', datasetId: base.boundDataset, assignmentId: base.boundSplit }
                : { type: 'register' })}>
                {base.boundSplit ? 'Review published Dev holdout' : 'Register published Dev input'}
              </Button>
            )}
            {base.nextStep === 'policy' && (
              <Button variant="primary" onClick={() => go('settings')}>Review evaluation policy</Button>
            )}
            <Button small onClick={() => go('pipelines')}>
              Manage pipelines
            </Button>
            {(base.nextStep === 'external' || base.nextStep === 'publication' || base.assignment && base.assignment.id !== base.boundSplit) && (
              <Button small onClick={() => show({ type: 'submit' })}>
                Import completed report
              </Button>
            )}
          </div>
          {base.input && (
            <details>
              <summary>Evaluator access</summary>
              <EvaluatorAccess key={base.binding} binding={base.binding} />
            </details>
          )}
        </div>
      ) : !data ? (
        <div role="status">
          {error || 'Loading training pipelines…'}
          {error && (
            <Button small onClick={refresh}>
              Retry connection
            </Button>
          )}
        </div>
      ) : (
        <>
          {base.assignment && (
            <p>
              {db.datasets.find((d) => d.id === base.dataset)?.name} · {base.assignment.name} v
              {base.assignment.version}
            </p>
          )}
          {audit && (
            <div className="stat-strip" aria-label="Observations by split">
              {(
                [
                  ['training', 'Training rows'],
                  ['validation', 'Validation rows'],
                  ['held_out_evaluation', 'Held-out rows'],
                ] as const
              ).map(([role, label]) => (
                <div key={role}>
                  <span>{label}</span>
                  <strong>{audit.counts[role].rows.toLocaleString()}</strong>
                </div>
              ))}
            </div>
          )}
          {!reviewAll && lost && (
            <p role="status">
              The saved default is unavailable.{' '}
              {data.entries.find((v) => v.id === data.defaultId)?.reason} Choose a version for this
              run.
            </p>
          )}
          {!reviewAll && override && !sampler && !selected && <p role="status">This pipeline version is unavailable. Choose an enabled version to train.</p>}
          {!reviewAll && (entries.length === 1 && selected && !lost && !hasSampler ? (
            <p>
              <strong>Training pipeline</strong> · {selected && recipeName(selected)} ·{' '}
              {selected?.version} · {selected?.source}
            </p>
          ) : entries.length > 0 ? (
            <Field
              label="Training pipeline"
              help={
                hasSampler
                  ? 'Pick one version for a single Vertex fit, choose Sampler to compare sampled tree configs, or use Explore models / Review all Dev pipelines below.'
                  : 'Pick a qualified version for a single Vertex fit, or use Explore models / Review all Dev pipelines below to compare multiple fits on the validation split.'
              }
            >
              <select
                value={sampler ? 'sampler' : (selected?.id ?? '')}
                onChange={(e) => {
                  choose(e.target.value)
                  setExplore(false)
                }}
              >
                <option value="">Choose a version</option>
                {hasSampler && selected && selected.id === baseline?.id && (
                  <option value={selected.id} hidden>
                    {recipeName(selected)} · {selected.version}
                  </option>
                )}
                {[...choices]
                  .sort((a, b) => order.indexOf(a.family) - order.indexOf(b.family))
                  .map((v) => (
                    <option key={v.id} value={v.id}>
                      {recipeName(v)} · {v.version} · {v.source}
                    </option>
                  ))}
                {hasSampler && <option value="sampler">Sampler</option>}
              </select>
            </Field>
          ) : (
            <p>{data.entries[0]?.reason || 'No compatible version is enabled for this project.'}</p>
          ))}
          <details>
            <summary>Training details</summary>
            <p>
              {p.horizon}-day target <code>{p.target}</code> · ROC AUC / scoring-v1 · Dev{' '}
              {data.project} ({data.region})
            </p>
            {audit && (
              <p>
                {audit.excluded_rows.toLocaleString()} rows excluded ·{' '}
                {audit.shared_patients.training__held_out_evaluation} patients shared by training
                and evaluation
              </p>
            )}
            <p>
              Snapshot <code>{base.dataset}</code>
              <br />
              Split <code>{base.split}</code>
            </p>
            <p>
              {!reviewAll && selected && (
                <>
                  Template <code>{selected.template}</code>
                  <br />
                </>
              )}
              Runner <code>{data.runner}</code>
              <br />
              Output <code>{data.root}</code>
            </p>
            <EvaluatorAccess key={data.binding} binding={data.binding} />
          </details>
          {!reviewAll && <div className="actions wrap">
            {entries.length > 0 && !sampler && !explore && (
              <Button
                variant="primary"
                disabled={!selected || action.busy}
                onClick={() =>
                  action.run(async () => {
                    if (!selected) return
                    const fit = { ...reviewedSplit(base, p.id), version: selected.id }
                    const earlier = pending.find((r) => sameFit(r, fit))
                    await launch(
                      earlier ?? { ...fit, id: 'ml-ui-' + crypto.randomUUID() },
                      Boolean(earlier),
                    )
                  })
                }
              >
                {action.busy
                  ? 'Submitting training…'
                  : 'Train ' + predictionQuestion(p) + ' challenger'}
              </Button>
            )}
            {!sampler && (
              <Button onClick={() => setExplore(!explore)} aria-expanded={explore}>
                {explore ? 'Back to single run' : 'Explore models'}
              </Button>
            )}
            {entries.length > 0 && <a className="btn secondary" href={'#/' + encodeURIComponent(p.id) + '/pipelines/train?compare=all'}>Review all Dev pipelines</a>}
            {hasSampler && baseline && selected?.id !== baseline.id && (
              <Button
                onClick={() => {
                  choose(baseline.id)
                  setExplore(false)
                }}
              >
                Use built-in baseline
              </Button>
            )}
            <Button onClick={() => go('pipelines')}>
              Manage pipelines
            </Button>
            {!entries.length && (
              <Button onClick={() => show({ type: 'submit' })}>Import completed report</Button>
            )}
          </div>}
          {!reviewAll && selected && !sampler && !explore && (
            <small>
              Training starts one billable Dev pipeline run. When it finishes, open the candidate in Models to evaluate it.
            </small>
          )}
          {(reviewAll || sampler || explore) && (
            <ExplorationForm
              key={reviewAll ? 'all' : sampler ? 'sampler' : 'explore'}
              capability={data}
              sampler={sampler && !reviewAll}
              allVersions={reviewAll}
            />
          )}
        </>
      )}
      <ErrorBox text={action.error} />
      {last && (
        <p role="status">
          Submitted Dev training run{' '}
          {last.run ? (
            <a href={vertexConsole(last.run)} target="_blank" rel="noreferrer">
              {last.id}
            </a>
          ) : (
            last.id
          )}
          .
        </p>
      )}
    </div>
  )
}
