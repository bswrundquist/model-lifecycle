import { useEffect, useState } from 'react'
import { Button, Empty, ErrorBox, Field, useAction } from '../components/ui'
import { useWorkspace } from '../components/workspace'
import { pipelineRequest } from '../components/usePipelineCatalog'
import { pollWhileVisible } from '../components/pollWhileVisible'
import {
  compareExplorations,
  configurations,
  eligibleTrials,
  type Exploration,
  type ExplorationRequest,
} from '../domain/explorations'
import { families, recipeName, reviewedSplit, type PipelineCapability } from '../domain/pipelines'
import { vertexConsole } from '../domain/vertex'
import { transaction } from '../domain/store'

export function ExplorationForm({
  capability,
  sampler = false,
  allVersions = false,
}: {
  capability: PipelineCapability
  sampler?: boolean
  allVersions?: boolean
}) {
  const { p, go } = useWorkspace(),
    action = useAction()
  const [versions, setVersions] = useState<string[]>(() => {
    const enabled = capability.entries.filter((v) => v.status === 'enabled')
    if (allVersions) return enabled.map((v) => v.id)
    if (!sampler) return enabled.filter((v) => v.source === 'Built-in').map((v) => v.id)
    return families
      .filter((f) => f !== 'nearest-centroid')
      .flatMap((f) => {
        const versions = enabled.filter((v) => v.family === f)
        const chosen = versions.find((v) => v.id === capability.defaultId) ?? versions[0]
        return chosen ? [chosen.id] : []
      })
  })
  const [limit, setLimit] = useState(sampler ? 2 : 1),
    [concurrency, setConcurrency] = useState(1),
    [minutes, setMinutes] = useState(45)
  const entries = capability.entries.filter(
    (v) => (allVersions || versions.includes(v.id)) && v.status === 'enabled',
  )
  const plans = entries.map((recipe) => ({
    recipe,
    parameters: configurations(recipe.qualification?.parameters ?? {}, limit, sampler),
  }))
  const fits = plans.reduce((sum, plan) => sum + plan.parameters.length, 0)
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        action.run(async () => {
          const review = reviewedSplit(capability, p.id)
          const config = {
            review,
            versions: entries.map((v) => v.id),
            perFamily: limit,
            concurrency,
            minutes,
            ...(sampler && { sampler: true as const }),
            ...(allVersions && { allVersions: true as const }),
          }
          const key = 'model-lifecycle.explore.' + JSON.stringify(config)
          const id = sessionStorage.getItem(key) || crypto.randomUUID()
          sessionStorage.setItem(key, id)
          await pipelineRequest<Exploration>('/api/pipelines/explore', {
            id,
            ...config,
          } satisfies ExplorationRequest)
          sessionStorage.removeItem(key)
          go('experiments')
        })
      }}
    >
      <h3>{allVersions ? 'Run all Dev pipelines' : sampler ? 'Sample model configurations' : 'Compare training recipes'}</h3>
      {sampler && (
        <p>
          Compare each recipe’s default with sampled tree counts and depths on the same validation
          split. Sampling uses seed 42.
        </p>
      )}
      <p>
        Validation ROC AUC · {p.target} · {capability.assignment?.name}
      </p>
      <fieldset>
        <legend>Recipes</legend>
        {capability.entries
          .filter((v) => !sampler || v.status === 'enabled')
          .map((v) => (
            <label className="check-row" key={v.id}>
              <input
                type="checkbox"
                checked={allVersions ? v.status === 'enabled' : versions.includes(v.id)}
                disabled={allVersions || v.status !== 'enabled'}
                onChange={(e) => {
                  const others = versions.filter(
                    (id) =>
                      capability.entries.find((entry) => entry.id === id)?.family !== v.family,
                  )
                  setVersions(e.target.checked ? [...others, v.id] : others)
                }}
              />
              {recipeName(v)} · {v.version}
              {v.reason && ' · ' + v.reason}
            </label>
          ))}
      </fieldset>
      <div className="form-grid">
        <Field label={allVersions ? "Fits per pipeline version" : "Trial limit per family"}>
          <select disabled={allVersions} value={limit} onChange={(e) => setLimit(Number(e.target.value))}>
            {[1, 2, 3].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </Field>
        <Field label="Maximum concurrent fits">
          <input
            type="number"
            min="1"
            max="4"
            value={concurrency}
            required
            onChange={(e) => setConcurrency(e.target.valueAsNumber)}
          />
        </Field>
        <Field label="Time budget (minutes)">
          <input
            type="number"
            min="1"
            max="120"
            value={minutes}
            required
            onChange={(e) => setMinutes(e.target.valueAsNumber)}
          />
        </Field>
      </div>
      <p>
        {fits} billable {fits === 1 ? 'fit' : 'fits'} ·{' '}
        {plans
          .map(({ recipe, parameters }) => recipeName(recipe) + ' × ' + parameters.length)
          .join(' · ')}
      </p>
      <small>
        Keep the workspace server running to enforce the time limit and confirm cancellations.
      </small>
      {sampler && fits > 0 && (
        <details>
          <summary>Sampled configurations</summary>
          {plans.map(({ recipe, parameters }) => (
            <div key={recipe.id}>
              <strong>{recipeName(recipe)}</strong>
              <ul>
                {parameters.map((v, i) => (
                  <li key={i}>
                    {Object.entries(v)
                      .map(([key, value]) => `${key} ${value}`)
                      .join(' · ') || 'Built-in defaults'}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </details>
      )}
      <div>
        <Button type="submit" disabled={fits < (sampler ? 2 : 1) || action.busy}>
          {allVersions ? 'Start ' + fits + (fits === 1 ? ' Dev fit' : ' Dev fits') : sampler ? 'Start Sampler in Dev' : 'Start exploration in Dev'}
        </Button>{' '}
        <Button onClick={() => go('experiments')}>View explorations</Button>
      </div>
      <ErrorBox text={action.error} />
    </form>
  )
}
function Leaderboard({ e }: { e: Exploration }) {
  const ranked = eligibleTrials(e)
  const bestScore = ranked[0]?.result?.score
  const tied = ranked.filter((t) => t.result?.score === bestScore).length > 1
  const recipes = [...new Set([...ranked, ...e.trials].map((t) => t.recipe.id))]
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Recipe</th>
            <th>Validation ROC AUC</th>
            <th>Fit time</th>
            <th>Eligible fits</th>
          </tr>
        </thead>
        <tbody>
          {recipes.map((id) => {
            const trials = e.trials.filter((t) => t.recipe.id === id),
              best = ranked.find((t) => t.recipe.id === id)
            return (
              <tr key={id}>
                <td>
                  <details>
                    <summary>
                      {recipeName(trials[0].recipe)} · {trials[0].recipe.version}
                    </summary>
                    <p>
                      <code>{trials[0].recipe.template}</code>
                    </p>
                    {trials.map((t) => (
                      <div key={t.id}>
                        <a href={vertexConsole(t.run)} target="_blank" rel="noreferrer">
                          Training log · {t.id}
                        </a>
                        <p>
                          {t.state} · {JSON.stringify(t.parameters)}
                          {t.result && ' · ' + t.result.score.toFixed(5)}
                          {t.seconds !== undefined && ' · ' + Math.round(t.seconds) + ' s total'}
                        </p>
                        {t.result && (
                          <p>
                            Bundle{' '}
                            <code>
                              {t.result.bundle.uri}#{t.result.bundle.generation}
                            </code>{' '}
                            · SHA-256 <code>{t.result.bundle.sha256}</code>
                          </p>
                        )}
                        {t.error && <p>{t.error}</p>}
                      </div>
                    ))}
                  </details>
                </td>
                <td>
                  {best?.result?.score.toFixed(5) ?? '—'}
                  {bestScore !== undefined &&
                    best?.result?.score === bestScore &&
                    (tied ? ' · Tied best' : ' · Top trial')}
                </td>
                <td>{best?.fitSeconds === undefined ? '—' : Math.round(best.fitSeconds) + ' s'}</td>
                <td>
                  {ranked.filter((t) => t.recipe.id === id).length} / {trials.length}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
function ExplorationResult({ e, refresh }: { e: Exploration; refresh: () => void }) {
  const action = useAction(),
    { go, p } = useWorkspace()
  const [selected, select] = useState(''),
    [reason, setReason] = useState(''),
    [partial, acknowledge] = useState(false)
  const ranked = eligibleTrials(e),
    trial = selected || ranked[0]?.id
  const incomplete = ranked.length !== e.trials.length,
    other = trial !== ranked[0]?.id
  async function finish(nominate: boolean) {
    await pipelineRequest('/api/pipelines/finish', {
      id: e.request.id,
      ...(nominate && { selection: { trial, reason, partial } }),
    })
    // Load the workspace revision committed atomically with the nomination.
    await transaction(() => undefined)
    refresh()
  }
  return (
    <section className="card form-card stack">
      <h2>
        {e.horizon}-day {e.target} ·{' '}
        {e.state === 'running' && e.stopRequestedAt !== undefined ? 'stopping' : e.state}
      </h2>
      <p>
        {new Date(e.created).toLocaleString()} · {e.counts.patients} validation patients ·{' '}
        {e.counts.positives} positive observations / {e.counts.rows} rows
      </p>
      <p>
        {e.request.sampler && 'Sampler · '}
        {e.trials.length} fits · up to {e.request.perFamily} per family · {e.request.concurrency}{' '}
        concurrent · {e.request.minutes} minutes · {e.direction} ROC AUC
      </p>
      <details>
        <summary>Evaluation context</summary>
        <p>
          <code>{e.request.review.dataset}</code>
          <br />
          <code>{e.request.review.split}</code> · {e.scorer} · seed {e.seed}
        </p>
      </details>
      <Leaderboard e={e} />
      {e.state === 'running' && (
        <div className="actions wrap">
          <Button
            small
            disabled={action.busy || e.stopRequestedAt !== undefined}
            onClick={() =>
              action.run(async () => {
                await pipelineRequest('/api/pipelines/stop', { id: e.request.id })
                refresh()
              })
            }
          >
            {e.stopRequestedAt !== undefined ? 'Stopping exploration…' : 'Stop remaining fits'}
          </Button>
          <small>
            {e.stopRequestedAt !== undefined
              ? 'Waiting for active Vertex jobs to stop.'
              : 'Drops queued fits and requests cancellation for active jobs. Completed fits stay available.'}
          </small>
        </div>
      )}
      {e.state === 'review' && (
        <>
          <Field label="Fitted trial to nominate">
            <select
              value={trial || ''}
              disabled={!ranked.length}
              onChange={(el) => select(el.target.value)}
            >
              {!ranked.length && <option value="">No eligible trials</option>}
              {ranked.map((t) => (
                <option key={t.id} value={t.id}>
                  {recipeName(t.recipe)} · {JSON.stringify(t.parameters)} ·{' '}
                  {t.result!.score.toFixed(5)}
                </option>
              ))}
            </select>
          </Field>
          {other && (
            <Field label="Reason for this nomination">
              <input
                value={reason}
                maxLength={1000}
                onChange={(el) => setReason(el.target.value)}
              />
            </Field>
          )}
          {incomplete && (
            <label>
              <input
                type="checkbox"
                checked={partial}
                onChange={(el) => acknowledge(el.target.checked)}
              />{' '}
              I acknowledge the partial results.
            </label>
          )}
          <div className="actions wrap">
            <Button
              disabled={
                action.busy ||
                !ranked.length ||
                (other && !reason.trim()) ||
                (incomplete && !partial)
              }
              onClick={() => action.run(() => finish(true))}
            >
              Nominate challenger
            </Button>
            <Button disabled={action.busy} onClick={() => action.run(() => finish(false))}>
              Close without nomination
            </Button>
          </div>
        </>
      )}
      {e.nomination && (
        <div>
          {e.nomination.reason && <p>Nomination reason · {e.nomination.reason}</p>}
          <Button
            onClick={() => go('challengers', p.id, { type: 'release', id: e.nomination!.model })}
          >
            Review nominated challenger
          </Button>
        </div>
      )}
      <ErrorBox text={action.error} />
    </section>
  )
}
export function LiveExplorations() {
  const { p } = useWorkspace()
  const [rows, setRows] = useState<Exploration[] | null>(null),
    [error, setError] = useState(''),
    [revision, refresh] = useState(0)
  const [compare, setCompare] = useState<string[]>([])
  useEffect(() => {
    return pollWhileVisible(
      async (signal) => {
        const data = await pipelineRequest<Exploration[]>(
          '/api/pipelines/experiments?project=' + encodeURIComponent(p.id),
          undefined,
          'GET',
          signal,
        )
        if (!Array.isArray(data))
          throw Error('The server could not provide the Vertex exploration history.')
        if (!signal.aborted) {
          setRows(data)
          setError('')
        }
        return data.some((e) => e.state === 'running') ? 10000 : 120000
      },
      (error) => setError(error instanceof Error ? error.message : 'Unable to load explorations.'),
    )
  }, [p.id, revision])
  const comparisons = (rows ?? []).filter((e) => compare.includes(e.request.id))
  const rankedExplorations = compareExplorations(comparisons)
  return (
    <>
      <ErrorBox text={error} />
      {error && (
        <Button small onClick={() => refresh((n) => n + 1)}>
          Retry loading experiments
        </Button>
      )}
      {!error && rows === null && <p role="status">Loading experiments…</p>}
      {!error && rows?.length === 0 && (
        <section className="card">
          <Empty
            title="No explorations yet"
            message="Start a Vertex exploration in Pipelines to compare cloud training recipes on the same validation split."
          />
        </section>
      )}
      {rows && rows.length > 1 && (
        <section className="card form-card">
          <h2>Compare explorations</h2>
          {rows.map((e) => (
            <label className="check-row" key={e.request.id}>
              <input
                type="checkbox"
                checked={compare.includes(e.request.id)}
                onChange={(el) =>
                  setCompare(
                    el.target.checked
                      ? [...compare, e.request.id]
                      : compare.filter((id) => id !== e.request.id),
                  )
                }
              />
              {new Date(e.created).toLocaleString()} · {e.trials.length} fits · {e.request.minutes}{' '}
              minutes
            </label>
          ))}
          {comparisons.length > 1 &&
            (rankedExplorations ? (
              <div className="table-scroll">
                <table aria-label="Best validation trial per exploration">
                  <thead>
                    <tr>
                      <th scope="col">Exploration</th>
                      <th scope="col">Best recipe</th>
                      <th scope="col">Validation ROC AUC</th>
                      <th scope="col">Eligible fits</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rankedExplorations.map(({ exploration: e, ranked }) => {
                      const top = ranked[0]
                      return (
                        <tr key={e.request.id}>
                          <th scope="row">{new Date(e.created).toLocaleString()}</th>
                          <td>
                            {recipeName(top.recipe)} · {top.recipe.version}
                          </td>
                          <td className="mono">{top.result!.score.toFixed(5)}</td>
                          <td>
                            {ranked.length} / {e.trials.length}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p>
                Comparison requires completed trials with the same target, snapshot, split,
                population and scoring objective.
              </p>
            ))}
        </section>
      )}
      {rows?.map((e) => (
        <ExplorationResult key={e.request.id} e={e} refresh={() => refresh((n) => n + 1)} />
      ))}
    </>
  )
}
