import { CloudResourceLinks } from '../components/CloudResourceLinks'
import { useId, useState } from 'react'
import {
  ArrowDownToLine,
  ChartNoAxesCombined,
  ChevronRight,
  CircleAlert,
  Cloud,
  FlaskConical,
  History,
  Layers3,
  Network,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Sprout,
} from 'lucide-react'
import { useWorkspace } from '../components/workspace'
import {
  Button,
  ErrorBox,
  evName,
  Field,
  fmtDate,
  fmtTime,
  IconTile,
  KeyValues,
  Note,
  PageTitle,
  TextLink,
  useAction,
} from '../components/ui'
import {
  activePolicy,
  byId,
  type CloudProjects,
  type Direction,
  type Environment,
  type EnvironmentResources,
  type Project,
  type ThresholdMode,
} from '../domain/types'
import {
  emptyCloudProjects,
  sharedResources,
  resourcesFor,
  saveResources,
  stageName,
  stages,
  usesExampleResources,
} from '../domain/cloud'
import { activeBinding, bindingResources, matchesBinding } from '../domain/bindings'
import { setPolicy, type PolicyInput } from '../domain/engine'
import { updateProjectNames, type ProjectNames } from '../domain/families'
import { registerReceipt, validateReceipt } from '../domain/published'
import { createProject, refreshedEvaluation, type NewProject } from '../domain/seed'
import { exportOriginal, resetDatabase, transaction, workspaceUrl } from '../domain/store'

type Rule = Pick<PolicyInput, 'metric' | 'label' | 'direction' | 'threshold' | 'mode'>
function CloudFields({
  value,
  change,
}: {
  value: CloudProjects
  change: (value: CloudProjects) => void
}) {
  return (
    <>
      <Field label="Vertex AI Pipelines project ID">
        <input
          className="mono"
          value={value.pipelineProjectId}
          spellCheck={false}
          autoCapitalize="none"
          onChange={(e) => change({ ...value, pipelineProjectId: e.target.value })}
        />
      </Field>
      <Field label="Data bucket project ID" help="The GCP project that owns the primary data bucket.">
        <input
          className="mono"
          value={value.bucketProjectId}
          spellCheck={false}
          autoCapitalize="none"
          onChange={(e) => change({ ...value, bucketProjectId: e.target.value })}
        />
      </Field>
      <Field label="Primary data bucket" help="Enter a bucket name or gs://bucket.">
        <input
          className="mono"
          value={value.bucketName}
          spellCheck={false}
          autoCapitalize="none"
          onChange={(e) => change({ ...value, bucketName: e.target.value })}
        />
      </Field>
    </>
  )
}
function CloudSettings() {
  const { p, resourceStage, chooseResources } = useWorkspace()
  return (
    <section
      className="card form-card cloud-settings"
      id="cloud-project-settings"
      tabIndex={-1}
      aria-labelledby="cloud-project-title"
    >
      <h2 id="cloud-project-title">
        <Cloud size={17} />
        Google Cloud projects
      </h2>
      <p>Resource mapping for {p.name}. Prepared handoffs keep their saved configuration.</p>
      <Field label="Configure environment">
        <select value={resourceStage} onChange={(e) => chooseResources(e.target.value as Environment)}>
          {stages.map((s) => (
            <option key={s} value={s}>
              {stageName[s]}
            </option>
          ))}
        </select>
      </Field>
      <CloudResourceLinks project={p} />
      <EnvironmentForm key={p.id + resourceStage} />
    </section>
  )
}

const additionalFields = [
  ['region', 'Vertex region', 'us-central1'],
  ['artifactProjectId', 'Model artifact bucket project ID', ''],
  ['artifactBucket', 'Model artifact bucket', 'gs://bucket'],
  ['bigQueryProjectId', 'BigQuery dataset project ID', 'Optional'],
  ['bigQueryDataset', 'BigQuery dataset ID', 'Optional'],
  ['bigQueryJobProjectId', 'BigQuery job project ID', 'Optional'],
] as const

function EnvironmentForm() {
  const { db, p, resourceStage, notify } = useWorkspace()
  const action = useAction()
  const [draft, setDraft] = useState<EnvironmentResources>()
  const value = draft ?? resourcesFor(p, resourceStage)
  const registered = activeBinding(resourceStage)
  const defaults = db.mode === 'demo' ? sharedResources(resourceStage) : bindingResources(registered)
  return (
    <>
      {usesExampleResources(p, resourceStage) && (
        <p className="muted">Example resource names for the local demo.</p>
      )}
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault()
          if (!draft) return
          action.run(async () => {
            await transaction((db) => {
              saveResources(byId(db.projects, p.id), resourceStage, draft)
            })
            setDraft(undefined)
            notify('Google Cloud projects saved.')
          })
        }}
      >
        <CloudFields value={value} change={(cloud) => setDraft({ ...value, ...cloud })} />
        {additionalFields.map(([key, label, placeholder]) => (
          <Field key={key} label={label}>
            <input
              className="mono"
              spellCheck={false}
              value={value[key]}
              placeholder={placeholder}
              onChange={(e) => setDraft({ ...value, [key]: e.target.value })}
            />
          </Field>
        ))}
        {value.pipelineProjectId === defaults.pipelineProjectId && !value.bigQueryDataset && (
          <Button onClick={() => setDraft({
            ...value,
            bigQueryProjectId: defaults.bigQueryProjectId,
            bigQueryDataset: defaults.bigQueryDataset,
            bigQueryJobProjectId: value.bigQueryJobProjectId || defaults.bigQueryJobProjectId,
          })}>
            Use {defaults.bigQueryDataset}
          </Button>
        )}
        {db.mode !== 'demo' && !matchesBinding(value, registered) && (
          <Button onClick={() => setDraft(defaults)}>Use registered {stageName[resourceStage]} resources</Button>
        )}
        {db.mode === 'demo' && resourceStage !== 'dev' && !value.pipelineProjectId && (
          <Button onClick={() => setDraft(defaults)}>Use shared project resources</Button>
        )}
        <ErrorBox text={action.error} />
        <div className="form-footer">
          <Button type="submit" disabled={!draft || action.busy}>
            Save Cloud Projects
          </Button>
        </div>
      </form>
    </>
  )
}
function RuleFields({ rule, set }: { rule: Rule; set: (rule: Rule) => void }) {
  return (
    <div className="form-grid">
      <Field label="Metric identifier">
        <input
          className="mono"
          value={rule.metric}
          onChange={(e) => set({ ...rule, metric: e.target.value })}
        />
      </Field>
      <Field label="Metric label">
        <input value={rule.label} onChange={(e) => set({ ...rule, label: e.target.value })} />
      </Field>
      <Field label="Direction">
        <select
          value={rule.direction}
          onChange={(e) => set({ ...rule, direction: e.target.value as Direction })}
        >
          <option value="maximize">Maximize</option>
          <option value="minimize">Minimize</option>
        </select>
      </Field>
      <Field label="Improvement rule">
        <select
          value={rule.mode}
          onChange={(e) => set({ ...rule, mode: e.target.value as ThresholdMode })}
        >
          <option value="absolute">Absolute improvement</option>
          <option value="percentage">Relative improvement (%)</option>
        </select>
      </Field>
      <Field
        label={'Minimum improvement' + (rule.mode === 'absolute' ? ' (absolute)' : ' (%)')}
        help="Ties always retain the champion."
      >
        <input
          type="number"
          step="any"
          min="0"
          value={Number.isFinite(rule.threshold) ? rule.threshold : ''}
          onChange={(e) => set({ ...rule, threshold: e.target.valueAsNumber })}
        />
      </Field>
    </div>
  )
}
function ProjectNameFields({
  value,
  change,
}: {
  value: ProjectNames
  change: (names: ProjectNames) => void
}) {
  const { db } = useWorkspace()
  const familiesId = useId(),
    outcomesId = useId()
  const families = new Set(db.projects.flatMap((p) => (p.family ? [p.family] : [])))
  const family = value.family?.trim().toLowerCase()
  const outcomes = new Set(
    db.projects.flatMap((p) => (p.family?.toLowerCase() === family && p.outcome ? [p.outcome] : [])),
  )
  return (
    <>
      <Field
        label="Model family (optional)"
        help="Type a new family name or choose an existing family to group related projects."
      >
        <input
          list={familiesId}
          placeholder="e.g. Modality Change"
          value={value.family ?? ''}
          onChange={(e) =>
            change({
              ...value,
              family: e.target.value,
              outcome: e.target.value.trim() ? value.outcome : undefined,
            })
          }
        />
      </Field>
      <datalist id={familiesId}>
        {[...families].map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      <Field label="Project name" help="Identifies this model project in the workspace.">
        <input
          required
          autoComplete="off"
          placeholder="e.g. Peritoneal Dialysis"
          value={value.name}
          onChange={(e) => change({ ...value, name: e.target.value })}
        />
      </Field>
      {family && (
        <Field label="Outcome">
          <input
            required
            list={outcomesId}
            placeholder="e.g. Change in dialysis modality"
            value={value.outcome ?? ''}
            onChange={(e) => change({ ...value, outcome: e.target.value })}
          />
        </Field>
      )}
      <datalist id={outcomesId}>
        {[...outcomes].map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
    </>
  )
}

export function EditProjectNames() {
  const { p, close, notify } = useWorkspace()
  const action = useAction()
  const [original] = useState<ProjectNames>(() => ({
    family: p.family,
    name: p.name,
    outcome: p.outcome,
  }))
  const [names, setNames] = useState(original)
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        action.run(async () => {
          await transaction((db) => updateProjectNames(db, p.id, original, names))
          close()
          notify('Project names saved.')
        })
      }}
    >
      <ProjectNameFields value={names} change={setNames} />
      <ErrorBox text={action.error} />
      <div className="form-footer">
        <Button type="submit" variant="primary" disabled={action.busy}>
          Save names
        </Button>
      </div>
    </form>
  )
}

export function ProjectEditor({ family }: { family?: string }) {
  const { go, notify, db, p, page } = useWorkspace(),
    a = useAction()
  const [input, set] = useState<NewProject>({
    family,
    name: '',
    outcome: family && page !== 'family' ? p.outcome : undefined,
    target: '',
    horizon: family && page !== 'family' ? p.horizon : 30,
    kind: 'Binary classification',
    label: 'ROC AUC',
    metric: 'roc_auc',
    direction: 'maximize',
    mode: 'absolute',
    threshold: 0.01,
    evaluation: 'initial',
  })
  const [receipt, setReceipt] = useState<ReturnType<typeof validateReceipt>>()
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        a.run(async () => {
          const { project, dataset } = await transaction((draft) => {
            const project = createProject(draft, input)
            const dataset = receipt && registerReceipt(draft, project, receipt)
            return { project, dataset }
          })
          if (dataset) {
            go('data', project.id, receipt?.assignments.length || dataset.published?.initialPatientRule
              ? { type: 'split', datasetId: dataset.id }
              : { type: 'dataset', id: dataset.id })
            notify('Project created and dataset registered.')
          } else {
            go('overview', project.id)
            notify('Model project created.')
          }
        })
      }}
    >
      <ProjectNameFields value={input} change={names => set({ ...input, ...names })} />
      {db.mode === 'live' && (
        <details>
          <summary>Connect an existing dataset or pipeline</summary>
          <div className="stack">
            <Field label="Start from a registration receipt" help="Import the project ID, target, horizon and published splits together. Creating the project opens the dataset for review.">
              <input type="file" accept=".json,application/json" disabled={a.busy} onChange={(event) => {
                const file = event.currentTarget.files?.[0]
                event.currentTarget.value = ''
                if (!file) return
                setReceipt(undefined)
                void a.run(async () => {
                  const parsed = validateReceipt(JSON.parse(await file.text()))
                  const snapshot = parsed.snapshot
                  if (db.projects.some((project) => project.id === snapshot.project))
                    throw Error('This receipt belongs to an existing project. Open that project’s Data page to register it.')
                  set(previous => ({ ...previous, projectId: snapshot.project, target: snapshot.target, horizon: snapshot.prediction_horizon_days }))
                  setReceipt(parsed)
                })
              }} />
            </Field>
            {receipt && <p role="status">
              {receipt.snapshot.dataset_name ?? receipt.snapshot.project} · {receipt.snapshot.profile.rows.toLocaleString()} rows · {receipt.assignments.length} saved splits.{' '}
              <Button small onClick={() => setReceipt(undefined)}>Remove receipt</Button>
            </p>}
            <Field label="Project ID (optional)" help="Use the ID from your pipeline reports. Leave blank to generate an ID.">
              <input value={input.projectId ?? ''} readOnly={Boolean(receipt)} maxLength={63} spellCheck={false}
                onChange={(event) => set({ ...input, projectId: event.target.value })} />
            </Field>
          </div>
        </details>
      )}
      <div className="form-grid">
        <Field label="Prediction target" help="Enter the exact target column name from the dataset.">
          <input
            required
            readOnly={Boolean(receipt)}
            value={input.target}
            onChange={(e) => set({ ...input, target: e.target.value })}
          />
        </Field>
        <Field label="Prediction horizon (days)">
          <input
            type="number"
            min="0"
            readOnly={Boolean(receipt)}
            value={Number.isFinite(input.horizon) ? input.horizon : ''}
            onChange={(e) => set({ ...input, horizon: e.target.valueAsNumber })}
          />
        </Field>
      </div>
      <Field label="Problem type" help={input.kind === 'Binary classification'
        ? db.mode === 'live'
          ? 'New projects accept external runs immediately via Import pipeline report. Managed Dev Vertex training also requires operator onboarding (bindings.py --onboard) for binary ROC AUC projects.'
          : 'Managed Dev training supports binary patient-day outcomes with numeric features, scored by ROC AUC.'
        : 'Managed Dev training does not run this problem type yet. Train in your own pipeline, then use Import pipeline report.'}>
        <select
          value={input.kind}
          onChange={(e) => {
            const kind = e.target.value as Project['kind']
            set({
              ...input,
              kind,
              ...(kind === 'Binary classification'
                ? { metric: 'roc_auc', label: 'ROC AUC', direction: 'maximize', threshold: 0.01 }
                : {
                    metric: 'rmse',
                    label: 'RMSE',
                    direction: 'minimize',
                    threshold: 0.2,
                  }),
            })
          }}
        >
          {['Binary classification', 'Regression', 'Time series forecasting'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </Field>
      <details>
        <summary>Dev Google Cloud projects (optional)</summary>
        <div className="stack">
          <CloudFields
            value={input.cloudProjects ?? emptyCloudProjects}
            change={(cloudProjects) => set({ ...input, cloudProjects })}
          />
        </div>
      </details>
      <details>
        <summary>Champion selection rule · {input.label}</summary>
        <RuleFields rule={input} set={(r) => set({ ...input, ...r })} />
      </details>
      <p className="muted">
        {input.direction === 'maximize' ? 'Higher' : 'Lower'} {input.label} wins.
        {' '}Replacing an existing champion requires at least {input.threshold}{input.mode === 'percentage' ? '% relative' : ' absolute'} improvement.
      </p>
      {db.mode === 'demo' && !input.family?.trim() && <Field
        label="Active evaluation version"
        help="The project starts with a synthetic data snapshot and a saved split for its first model comparison."
      >
        <select
          value={input.evaluation}
          onChange={(e) => set({ ...input, evaluation: e.target.value as NewProject['evaluation'] })}
        >
          <option value="initial">Starter holdout v1 · scoring-v1</option>
          <option value="refresh">Revised holdout v2 · scoring-v2</option>
        </select>
      </Field>}
      <ErrorBox text={a.error} />
      <div className="form-footer">
        <Button type="submit" variant="primary" icon={Plus} disabled={a.busy}>
          Create Project
        </Button>
      </div>
    </form>
  )
}
export function Settings() {
  const { db, p, go, notify, show } = useWorkspace(),
    policy = activePolicy(db, p),
    a = useAction(),
    [reset, setReset] = useState(false)
  const [rule, setRule] = useState<Rule>({
    metric: policy.metric,
    label: policy.label,
    direction: policy.direction,
    mode: policy.mode,
    threshold: policy.threshold,
  })
  const [ev, setEv] = useState(policy.evaluationId),
    [saved, setSaved] = useState('')
  const evaluations = db.evaluations.filter((evaluation) => evaluation.projectId === p.id)
  return (
    <>
      <PageTitle
        title="Project Settings"
        subtitle="Set the rule for choosing a champion and manage this project's training pipelines and cloud resources."
      />
      <div className="settings-layout">
        <section className="card form-card">
          <div className="card-heading">
            <h2>
              <SlidersHorizontal size={18} />
              Champion selection rule
            </h2>
            <span className="version-chip">v{policy.version}</span>
          </div>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault()
              a.run(async () => {
                const v = await transaction((d) =>
                  setPolicy(d, byId(d.projects, p.id), { ...rule, evaluationId: ev }),
                )
                setSaved('Policy v' + v.version + ' is active.')
                notify('Champion selection rule saved.')
              })
            }}
          >
            <RuleFields
              rule={rule}
              set={(v) => {
                setRule(v)
                setSaved('')
              }}
            />
            <Field label="Active evaluation version" help="The saved holdout and scoring method that every candidate must use to challenge the current champion.">
              <select
                value={ev}
                disabled={!evaluations.length}
                onChange={(e) => {
                  setEv(e.target.value)
                  setSaved('')
                }}
              >
                {!ev && (
                  <option value="">
                    {evaluations.length ? 'Select an evaluation' : 'No evaluation configured'}
                  </option>
                )}
                {evaluations.map((v) => (
                  <option value={v.id} key={v.id}>
                    {evName(db, v.id)} · {v.scoringId}
                  </option>
                ))}
              </select>
            </Field>
            {!evaluations.length && (
              <TextLink onClick={() => go('data')}>Open project data</TextLink>
            )}
            <Note>
              Changes create a new policy version. Open comparisons refresh against the active policy
              and current champion. Recorded decisions keep their original evidence.
            </Note>
            <ErrorBox text={a.error} />
            {saved && (
              <div role="status" className="success-text">
                {saved}
              </div>
            )}
            <div className="form-footer">
              <Button type="submit" variant="primary" disabled={a.busy}>
                Save Policy
              </Button>
            </div>
          </form>
        </section>
        <div className="stack">
          <section className="card form-card">
            <h2>
              <Layers3 size={17} />
              Model project
            </h2>
            <KeyValues
              rows={[
                ['Model family', p.family || 'Standalone project'],
                ['Project name', p.name],
                ['Project ID', <code>{p.id}</code>],
                ...(p.outcome ? [['Outcome', p.outcome] as [string, string]] : []),
                ['Target', p.target],
                ['Horizon', p.horizon + ' days'],
                ['Problem type', p.kind],
              ]}
            />
            <div className="actions wrap">
              <Button small onClick={() => show({ type: 'editProjectNames' })}>
                Edit names
              </Button>
              <TextLink onClick={() => show({ type: 'project' })}>Create another project</TextLink>
            </div>
          </section>
          {db.mode === 'live' && (
            <section className="card form-card">
              <h2>
                <Network size={17} />
                Training pipelines
              </h2>
              <p className="muted">
                Register Artifact Registry pipeline templates, choose the project default, or launch a Vertex AI training
                run from Pipelines.
              </p>
              <div className="actions wrap">
                <Button small onClick={() => go('pipelines')}>
                  Manage pipelines
                </Button>
                <Button small onClick={() => go('training')}>
                  Training &amp; runs
                </Button>
              </div>
            </section>
          )}
          <CloudSettings />
          <section className="card form-card">
            <h2>
              <History size={17} />
              Policy history
            </h2>
            {db.policies
              .filter((v) => v.projectId === p.id)
              .sort((a, b) => b.version - a.version || b.createdAt - a.createdAt)
              .map((v) => (
                <details key={v.id}>
                  <summary>
                    Policy v{v.version}
                    {v.id === policy.id && ' · Active'} · {fmtDate(v.createdAt, true)} ·{' '}
                    {fmtTime(v.createdAt)}
                  </summary>
                  <KeyValues
                    rows={[
                      ['Selection', v.direction + ' ' + v.label],
                      ['Threshold', v.threshold + ' ' + v.mode],
                      ['Evaluation', evName(db, v.evaluationId)],
                      ['Policy ID', <code>{v.id}</code>],
                    ]}
                  />
                </details>
              ))}
          </section>
          {(db.experiments.some((e) => e.projectId === p.id) ||
            db.spaces.some((s) => s.projectId === p.id)) && (
            <section className="card form-card">
              <details>
                <summary>Historical training evidence</summary>
                <p className="muted">
                  Inspect earlier experiments, individual trial results, and the settings each trial could use.
                </p>
                <div className="actions wrap">
                  <Button small onClick={() => go('experiments')}>
                    Experiments
                  </Button>
                  <Button small onClick={() => go('spaces')}>
                    Search Spaces
                  </Button>
                </div>
              </details>
            </section>
          )}
          <section className="card form-card">
            <h2>
              <FlaskConical size={17} />
              Demo workspace
            </h2>
            <p className="muted">
              {db.mode === 'demo'
                ? 'Demo activity is stored in this browser.'
                : 'Live projects and history are shared by browsers connected to this app.'}
            </p>
            <div className="actions">
              <a className="btn secondary" href={workspaceUrl(db.mode === 'demo' ? 'live' : 'demo')}>
                {db.mode === 'demo' ? 'Open live workspace' : 'Open demo workspace'}
              </a>
              {localStorage.getItem('model-lifecycle.workspace.v2') && (
                <Button onClick={() => exportOriginal()}>Download original browser history</Button>
              )}
            </div>
            {db.mode === 'demo' &&
              (reset ? (
                <div className="stack">
                  <Note>
                    Reset {db.projects.length} demo projects, {db.decisions.length} decisions and{' '}
                    {db.environmentHandoffs?.length ?? 0} handoffs in this browser.
                  </Note>
                  <div className="actions">
                    <Button onClick={() => setReset(false)}>Keep data</Button>
                    <Button
                      variant="danger"
                      onClick={() =>
                        a.run(async () => {
                          await resetDatabase()
                          go('overview', 'hospitalization-30d')
                          notify('Demo data reset.')
                        })
                      }
                    >
                      Confirm Reset
                    </Button>
                  </div>
                </div>
              ) : (
                <Button icon={RotateCcw} onClick={() => setReset(true)}>
                  Reset Demo Data
                </Button>
              ))}
          </section>
        </div>
      </div>
    </>
  )
}
export function Scenarios() {
  const { db, go, show, notify } = useWorkspace(),
    a = useAction()
  function open(project: string, panel: Parameters<typeof show>[0]) {
    go('overview', project)
    show(panel)
  }
  const hospital = 'hospitalization-30d',
    temporal = 'treatment-volume'
  if (!db.projects.some((p) => p.id === temporal))
    return <Note>The workspace is ready for new Vertex runs. To try the seeded examples, open Project Settings and choose Reset Demo Data.</Note>
  return (
    <div className="stack">
      <p className="muted">
        Run these in order to reproduce the reference comparisons. Project Settings can reset the
        starting scores.
      </p>
      <div className="scenario-list">
        <button onClick={() => open(hospital, { type: 'submit' })}>
          <IconTile icon={FlaskConical} />
          <div>
            <strong>Hospitalization challenger</strong>
            <p>
              Submit a pipeline candidate that scores 0.812 against the 0.800 ROC AUC champion on the
              original holdout.
            </p>
          </div>
          <ChevronRight />
        </button>
        <button
          onClick={() =>
            a.run(async () => {
              await transaction((d) => refreshedEvaluation(d, byId(d.projects, hospital)))
              open(hospital, { type: 'submit', example: 'reevaluation' })
              notify('New snapshot, split assignment, and active evaluation version registered.')
            })
          }
        >
          <IconTile icon={ArrowDownToLine} tone="blue" />
          <div>
            <strong>External reevaluation</strong>
            <p>
              Register a refreshed snapshot and submit a challenger. Following the first scenario,
              compare 0.818 with 0.824.
            </p>
          </div>
          <ChevronRight />
        </button>
        <button onClick={() => open(temporal, { type: 'submit' })}>
          <IconTile icon={ChartNoAxesCombined} tone="green" />
          <div>
            <strong>Temporal forecasting</strong>
            <p>Submit a forecast candidate and reduce held-out RMSE from 10.0 to 9.7.</p>
          </div>
          <ChevronRight />
        </button>
      </div>
      <h3>Additional cases</h3>
      <div className="actions wrap">
        <Button icon={Sprout} onClick={() => show({ type: 'project' })}>
          First champion
        </Button>
        <Button icon={CircleAlert} onClick={() => show({ type: 'submit', example: 'missing-lineage' })}>
          Missing provenance
        </Button>
        <Button icon={RotateCcw} onClick={() => show({ type: 'submit', example: 'retry' })}>
          Evaluation retry
        </Button>
      </div>
      <ErrorBox text={a.error} />
    </div>
  )
}
