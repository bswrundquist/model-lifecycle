import { useId, useState } from 'react'
import { useWorkspace } from '../components/workspace'
import { Button, ErrorBox, Field, useAction } from '../components/ui'
import { pipelineRequest, usePipelineCatalog } from '../components/usePipelineCatalog'
import { families, familyNames, recipeName, type RecipeFamily, familyLabel } from '../domain/pipelines'
import { workspaceUrl } from '../domain/store'
import { vertexConsole } from '../domain/vertex'

export function TrainingPipelines() {
  const { db, p, go } = useWorkspace(),
    action = useAction()
  const { data, error, refresh } = usePipelineCatalog()
  const [choice, setChoice] = useState<string>()
  const [message, setMessage] = useState('')
  const [validation, setValidation] = useState<{ id: string; error?: string; message?: string }>()
  const [uriError, setUriError] = useState('')
  const [projectError, setProjectError] = useState('')
  const uriMessage = useId()
  const [family, setFamily] = useState<RecipeFamily>('nearest-centroid')
  if (db.mode !== 'live')
    return (
      <section className="card form-card stack" aria-labelledby="project-pipelines-heading">
        <h2 id="project-pipelines-heading">Training pipelines</h2>
        <p className="muted">
          In the live workspace, qualified Vertex AI pipeline templates are registered here, set as the project
          default, and launched directly against your pinned Dev split. In demo mode, rehearse candidate evaluation
          and promotion with simulated scores.
        </p>
        <div className="actions wrap">
          <Button onClick={() => go('challengers', p.id, { type: 'submit' })}>
            Submit Challenger
          </Button>
          <a className="btn secondary" href={workspaceUrl('live')}>
            Open live workspace
          </a>
        </div>
      </section>
    )
  return (
    <section className="card form-card stack" aria-labelledby="project-pipelines-heading">
      <h2 id="project-pipelines-heading">Training pipelines</h2>
      {!data && !error && <p role="status">Reading project pipelines…</p>}
      {data && (
        <>
          {data.entries.length === 0 && <p>No pipeline is assigned to {p.name}. Register a template or import a completed model from Models.</p>}
          {data.reason && <p>{data.reason}</p>}
          {data.entries.map((v) => (
            <div key={v.id} className="project-pipeline-row">
              <details>
                <summary>
                  {recipeName(v)} · {v.version} · {v.status}{data.defaultId === v.id && ' · Project default'}
                </summary>
                <p>
                  {v.owner} · {familyLabel(v.family)} · {v.source}
                </p>
                <code>{v.template}</code>
                {v.reason && <p>{v.reason}</p>}
                {v.qualification?.run && (
                  <p>
                    <a href={vertexConsole(v.qualification.run)} target="_blank" rel="noreferrer">
                      Qualification run
                    </a>
                  </p>
                )}
                {v.status === 'draft' && (
                  <Button
                    small
                    disabled={action.busy}
                    onClick={() =>
                      action.run(async () => {
                        setValidation({ id: v.id })
                        try {
                          await pipelineRequest('/api/pipelines/validate', {
                            project: p.id,
                            version: v.id,
                          })
                          setValidation({
                            id: v.id,
                            message:
                              'Template arguments, challenger output and runner read access verified.',
                          })
                        } catch (error) {
                          setValidation({
                            id: v.id,
                            error:
                              error instanceof Error ? error.message : 'Template validation failed.',
                          })
                        }
                      })
                    }
                  >
                    Validate template
                  </Button>
                )}
                {validation?.id === v.id && <ErrorBox text={validation.error} />}
                {validation?.id === v.id && validation.message && (
                  <p role="status">{validation.message}</p>
                )}
                {v.status === 'draft' && (
                  <p>
                    {data.ready ? 'For a billable Dev qualification, the platform operator runs ' : 'After configuring the bound Dev holdout and scoring policy, the operator can qualify with '}
                    <code>
                      npm run pipeline -- qualify --project {p.id} --version {v.id}
                    </code>
                    .
                  </p>
                )}
              </details>
              {v.status === 'enabled' && (
                <a className="btn secondary small" aria-label={'Review ' + recipeName(v) + ' ' + v.version}
                  href={'#/' + encodeURIComponent(p.id) + '/pipelines/train/' + encodeURIComponent(v.id)}>Review training</a>
              )}
            </div>
          ))}
          {data.entries.length > 0 && <details>
            <summary>Project default</summary>
            <div className="stack">
              <Field label="Project default">
                <select
                  value={choice ?? data.defaultId ?? ''}
                  onChange={(e) => setChoice(e.target.value)}
                >
                  <option value="">No saved default</option>
                  {data.entries
                    .filter((v) => v.status === 'enabled' || v.id === data.defaultId)
                    .map((v) => (
                      <option key={v.id} disabled={v.status !== 'enabled'} value={v.id}>
                        {recipeName(v)} · {v.version} · {v.status}
                      </option>
                    ))}
                </select>
              </Field>
              <div>
                <Button
                  disabled={action.busy || choice === undefined}
                  onClick={() =>
                    action.run(async () => {
                      try {
                        await pipelineRequest('/api/pipelines/default', {
                          project: p.id,
                          version: choice || null,
                          revision: data.assignmentRevision,
                        })
                        setMessage('Project default saved.')
                      } finally {
                        setChoice(undefined)
                        refresh()
                      }
                    })
                  }
                >
                  Save default
                </Button>
              </div>
            </div>
          </details>}
        </>
      )}
      <details>
        <summary>Register template</summary>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault()
            const form = e.currentTarget,
              values = new FormData(form)
            const projects = db.projects.filter((m) => values.getAll('projects').includes(m.id))
            action.run(async () => {
              setUriError('')
              setProjectError('')
              if (!projects.length) {
                setProjectError('Select at least one model project for this template.')
                return
              }
              try {
                await pipelineRequest('/api/pipelines/register', {
                  name: values.get('name'),
                  version: values.get('version'),
                  owner: values.get('owner'),
                  template: values.get('template'),
                  family,
                  projects: projects.map((m) => m.id),
                  targets: [...new Set(projects.map((m) => m.target))],
                  horizons: [...new Set(projects.map((m) => m.horizon))],
                  inputContract: values.get('input'),
                  scorer: values.get('scorer'),
                })
              } catch (error) {
                if (error instanceof Error && /Template URI|repository/.test(error.message)) {
                  setUriError(error.message)
                  return
                }
                throw error
              }
              form.reset()
              setMessage('Draft registered. Open its version details for validation and qualification.')
              refresh()
            })
          }}
        >
          <Field label="Display name">
            <input name="name" maxLength={100} required />
          </Field>
          <Field label="Template owner">
            <input name="owner" maxLength={100} required />
          </Field>
          <Field label="Version">
            <input name="version" maxLength={100} required />
          </Field>
          <Field label="Digest-qualified template URI">
            <input
              name="template"
              type="url"
              required
              aria-invalid={Boolean(uriError)}
              aria-describedby={uriError ? uriMessage : undefined}
              placeholder="https://…/package/sha256:…"
            />
          </Field>
          {uriError && <small role="alert" id={uriMessage}>{uriError}</small>}
          <Field label="Training algorithm">
            <select value={family} onChange={(e) => setFamily(e.target.value as RecipeFamily)}>
              {families.map((f) => (
                <option key={f} value={f}>
                  {familyNames[f]}
                </option>
              ))}
            </select>
          </Field>
          <fieldset>
            <legend>Model projects and supported targets</legend>
            {db.projects.map((m) => (
              <label key={m.id} className="check-row">
                <input
                  type="checkbox"
                  name="projects"
                  value={m.id}
                  defaultChecked={m.id === p.id}
                />
                {m.name} · {m.target} · {m.horizon} days
              </label>
            ))}
            {projectError && <small role="alert">{projectError}</small>}
          </fieldset>
          <Field label="Input contract">
            <input name="input" required defaultValue="model-lifecycle-model-inputs/v1" />
          </Field>
          <Field label="Scoring contract">
            <input name="scorer" required defaultValue="scoring-v1" />
          </Field>
          <Button type="submit" disabled={action.busy}>
            Register draft
          </Button>
        </form>
      </details>
      <ErrorBox text={error || action.error} />
      {error && <Button small onClick={refresh}>Retry project pipelines</Button>}
      {message && <p role="status">{message}</p>}
    </section>
  )
}
