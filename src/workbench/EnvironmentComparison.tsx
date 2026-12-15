import { useState } from 'react'
import { Columns3 } from 'lucide-react'
import { Button } from '../components/ui'
import type { Run, Settings } from '../corporate'
import { declaredRule, describeRule } from '../operatingRules'
import { matchesPublication } from './bindingOptions'
import { useBoard } from './context'
import { allowed, settingsIssue } from './lifecycle'
import { href } from './navigation'
import { Badge, CopyValue, Dialog, Notice, readable, Value } from './primitives'
import './environment-comparison.css'

const limits = ['cpu', 'memory', 'budget', 'timeoutSeconds', 'concurrency', 'retries'] as const
export function sameLimits(first: Partial<Settings>, other: Partial<Settings>) {
  return limits.every((key) => first[key] != null && first[key] === other[key])
}

function EnvironmentTable({ source }: { source?: Run }) {
  const { state, profile, model, binding } = useBoard()
  if (!profile || !model) return null
  const reference = source?.resolved.settings ?? {
    ...state.defaults,
    ...profile.settings,
    ...binding?.settings,
  }
  const profiles = state.profiles
    .filter((p) => allowed(state, 'viewer', { model: model.id, environment: p.id }))
    .sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name))
  function rank(id: string) {
    return id === profile!.id ? 0 : profile!.destinations.includes(id) ? 1 : 2
  }
  return (
    <>
      <div className="wb-meta">
        <strong>{model.name}</strong>
        <span>
          {source ? 'Compared with the champion trained in ' : 'Compared with current settings in '}
          {profile.name}
        </span>
      </div>
      {source && (
        <div className="wb-meta">
          <span>Pinned recipe</span>
          <Value value={source.resolved.pipeline.entryPoint} label="recipe entry point" />
          <Value
            value={source.resolved.pipeline.commit}
            label="recipe commit"
            display={source.resolved.pipeline.commit.slice(0, 12)}
          />
          {model.task !== 'regression' && source.resolved.pipeline.adapter === 'healthpipe-v1' && (
            <Badge>{describeRule(declaredRule(model.task, source.resolved.config))}</Badge>
          )}
        </div>
      )}
      <p>
        Matching limits cover CPU, memory, trials, deadline, shared job limit and retries. Review the
        destination inputs and identities before retraining. Preflight checks the registered resources and the
        compiled template.
      </p>
      <div
        className="wb-table wb-env-comparison"
        role="region"
        aria-label="Environment settings"
        tabIndex={0}
      >
        <table>
          <thead>
            <tr>
              <th scope="col">Environment</th>
              <th scope="col">Training limits</th>
              <th scope="col">Execution</th>
              <th scope="col">Inputs and artifacts</th>
            </tr>
          </thead>
          <tbody>
            {profiles.map((p) => {
              const here = p.id === profile.id
              const direct = profile.destinations.includes(p.id)
              const scope = { model: model.id, environment: p.id }
              const b = state.bindings.find((row) => row.model === model.id && row.environment === p.id)
              const original = here && source ? source.resolved : undefined
              const s = original?.settings ?? { ...state.defaults, ...p.settings, ...b?.settings }
              const data =
                original?.dataset ??
                state.datasets.find(
                  (d) => d.id === b?.dataset && d.environment === p.id && d.model === model.id,
                )
              const recipe =
                original?.pipeline ??
                (direct && source
                  ? source.resolved.pipeline
                  : state.pipelines.find((pipe) => pipe.id === b?.pipeline))
              const gates = (original?.binding ?? b)?.policy.approvals
              const problem =
                !b && !original
                  ? 'Add a model binding.'
                  : !data
                    ? 'Choose approved data.'
                    : !recipe || !matchesPublication(recipe, data)
                      ? 'The default dataset and recipe do not match.'
                      : source &&
                          direct &&
                          (source.resolved.dataset.fingerprint === data.fingerprint ||
                            source.resolved.dataset.inputManifest === data.inputManifest)
                        ? 'Choose distinct destination data.'
                        : b && !original
                          ? settingsIssue(b, recipe, s, {}, direct ? source : undefined)
                          : ''
              return (
                <tr key={p.id}>
                  <th scope="row">
                    <a href={href('resources', scope)}>{p.name}</a>
                    <small>
                      {original
                        ? 'Frozen source'
                        : here
                          ? 'Selected'
                          : direct
                            ? 'Next destination'
                            : 'Other environment'}
                    </small>
                    {gates && (
                      <small>
                        {gates.length
                          ? 'Approval for ' + gates.map(readable).join(', ')
                          : 'No approval gates'}
                      </small>
                    )}
                    {problem && <Notice tone="warn">{problem}</Notice>}
                  </th>
                  {original || b ? (
                    <>
                      <td data-column="Training limits">
                        {!here && (
                          <Badge tone={sameLimits(reference, s) ? 'good' : 'info'}>
                            {sameLimits(reference, s) ? 'Matching limits' : 'Different limits'}
                          </Badge>
                        )}
                        <div>
                          {s.cpu} CPU · {s.memory} GiB · {s.budget} trials
                        </div>
                        <small>
                          {s.timeoutSeconds} s · {s.concurrency} shared jobs · {s.retries} retries
                        </small>
                      </td>
                      <td data-column="Execution">
                        <Value label={p.name + ' project'} value={s.project} />
                        <div>
                          <Value label={p.name + ' region'} value={s.region} />
                        </div>
                        <Value label={p.name + ' training identity'} value={s.runner} />
                      </td>
                      <td data-column="Inputs and artifacts">
                        {data && (
                          <>
                            <a href={href('data', { ...scope, id: data.id })}>
                              {data.id} · v{data.revision}
                            </a>
                            <small>
                              {data.rows.toLocaleString()} rows · {data.sensitivity}
                            </small>
                            <CopyValue
                              label={p.name + ' input manifest'}
                              value={data.inputManifest}
                              text="Copy input URI"
                            />
                          </>
                        )}
                        <div>
                          <Value label={p.name + ' artifact root'} value={s.artifactRoot} />
                        </div>
                      </td>
                    </>
                  ) : (
                    <td colSpan={3}>
                      <a href={href('resources', scope)}>Configure environment</a>
                    </td>
                  )}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <p className="wb-caption">
        The execution project and region set the shared quota scope. Cost labels do not change it. A new fit
        can select a different model and a different automatic cutoff. Verify the destination scores before
        acceptance.
      </p>
    </>
  )
}

export function EnvironmentComparison({ source }: { source?: Run }) {
  const [visible, show] = useState(false)
  return (
    <>
      <Button variant="secondary" small icon={Columns3} onClick={() => show(true)}>
        Compare environments
      </Button>
      {visible && (
        <Dialog title="Compare environments" wide close={() => show(false)}>
          <EnvironmentTable source={source} />
        </Dialog>
      )}
    </>
  )
}
