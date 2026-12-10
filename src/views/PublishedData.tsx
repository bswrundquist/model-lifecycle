import { activeBinding, matchesBinding, receiptUrlFor } from '../domain/bindings'
import { resourcesFor } from '../domain/cloud'
import { bundledHorizon, receiptPath } from '../domain/families'
import { useEffect, useState, type ReactNode } from 'react'
import { Database as DatabaseIcon, FileCheck2 } from 'lucide-react'
import { useWorkspace } from '../components/workspace'
import { Snippet } from '../components/Snippet'
import {
  ArtifactPath,
  Button,
  ErrorBox,
  Field,
  KeyValues,
  Note,
  downloadJson,
  useAction,
} from '../components/ui'
import {
  activatePatientHoldout,
  loadBundledReceipt,
  registerReceipt,
  roleKeys,
  methodNames,
  validateReceipt,
} from '../domain/published'
import type exampleReceipt from '../../public/datasets/patient-observations.json'
import { transaction } from '../domain/store'
import { pipelineRequest } from '../components/usePipelineCatalog'
import { trainingCapability } from '../domain/preflight'
import {
  activePolicy,
  byId,
  partitions,
  type Assignment,
  type Dataset,
  type PublishedConfig,
} from '../domain/types'

function ManifestExample() {
  const { p } = useWorkspace()
  const exampleProject = Object.hasOwn(activeBinding('dev').horizons, p.id) ? p.id : 'hospitalization-30d'
  const [example, setExample] = useState<typeof exampleReceipt>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    loadBundledReceipt(exampleProject)
      .then((raw) => {
        if (active) setExample(raw as typeof exampleReceipt)
      })
      .catch(() => {
        if (active) setError('Close and reopen the example to retry loading the manifest.')
      })
    return () => {
      active = false
    }
  }, [exampleProject])
  if (error) return <ErrorBox text={error} />
  if (!example) return <p role="status">Loading example…</p>
  const { snapshot, dataset } = example
  const excerpt = {
    format: snapshot.format,
    project: snapshot.project,
    target: snapshot.target,
    objects: snapshot.objects.slice(0, 1),
  }
  return (
    <div className="stack">
      <p>
        Ingestion creates this manifest for the published dataset. Each entry pins one Parquet file
        by its GCS URI, object generation, and SHA-256 checksum.
      </p>
      <small>Manifest excerpt · 1 of {snapshot.objects.length} files</small>
      <pre tabIndex={0} aria-label="Example dataset manifest JSON">
        {JSON.stringify(excerpt, null, 2)}
      </pre>
      <ArtifactPath value={dataset.uri} />
      <p>
        The split step creates the registration receipt. It includes this snapshot and its saved split
        manifests. Use the receipt in the upload field below.
      </p>
      <div className="actions wrap">
        <Button onClick={() => downloadJson(JSON.stringify(snapshot, null, 2), 'dataset-manifest.json')}>
          Download full manifest
        </Button>
        <a href={receiptPath(exampleProject)} download="registration-receipt.json">
          Download example receipt
        </a>
      </div>
    </div>
  )
}

export function CreatePublishedDataset({ previous }: { previous?: Dataset }) {
  const { p, replace, notify } = useWorkspace()
  const action = useAction()
  const [source, setSource] = useState<ReturnType<typeof validateReceipt>>()
  const [error, setError] = useState('')
  const [name, setName] = useState(previous?.name ?? '')
  const [start, setStart] = useState(''),
    [end, setEnd] = useState('')
  useEffect(() => {
    let active = true
    loadBundledReceipt(p.id)
      .then((raw) => {
        const receipt = validateReceipt(raw, p)
        if (!active) return
        setSource(receipt)
        setStart(previous?.start ?? receipt.snapshot.profile.start)
        setEnd(previous?.end ?? receipt.snapshot.profile.end)
      })
      .catch((err: Error) => {
        if (active) setError(err.message)
      })
    return () => {
      active = false
    }
  }, [p.id, previous?.id])
  if (error) return <ErrorBox text={error} />
  if (!source) return <p role="status">Reading the published source snapshot…</p>
  const { snapshot } = source
  const files = snapshot.objects.filter((f) => start <= f.event_date && f.event_date <= end)
  const valid =
    name.trim() && files.length > 0 && start >= snapshot.profile.start && end <= snapshot.profile.end
  async function create() {
    const query = new URLSearchParams({
      project: p.id,
      binding: activeBinding('dev').revision,
      name: name.trim(),
      start,
      end,
    })
    const raw = await pipelineRequest<unknown>('/api/patient-dataset?' + query, undefined, 'POST')
    const dataset = await transaction((draft) => registerReceipt(draft, byId(draft.projects, p.id), raw))
    notify('Dataset created. Choose the patient split for this snapshot.')
    replace({ type: 'split', datasetId: dataset.id })
  }
  return (
    <div className="stack">
      <p>
        Create a named dataset from the published Dev patient observations. Select the prediction dates
        to include; the new snapshot reuses the original Parquet files without copying raw data.
      </p>
      <Note>
        Custom date-range snapshots are designed for external training pipelines (submitted via{' '}
        <strong>Import pipeline report</strong>). Managed Vertex AI training in Dev runs on the
        project’s bound full snapshot.
      </Note>
      <KeyValues
        rows={[
          ['Prediction target', snapshot.target],
          ['Features', snapshot.features.join(', ')],
          ['Source dates', snapshot.profile.start + ' – ' + snapshot.profile.end],
        ]}
      />
      <Field label="Dataset name">
        <input maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <div className="form-grid">
        <Field label="First prediction date">
          <input
            type="date"
            min={snapshot.profile.start}
            max={snapshot.profile.end}
            value={start}
            onChange={(e) => setStart(e.target.value)}
          />
        </Field>
        <Field label="Last prediction date">
          <input
            type="date"
            min={start || snapshot.profile.start}
            max={snapshot.profile.end}
            value={end}
            onChange={(e) => setEnd(e.target.value)}
          />
        </Field>
      </div>
      <p role="status">
        {files.length} dated files · {files.reduce((n, file) => n + file.rows, 0).toLocaleString()}{' '}
        observations
      </p>
      <ErrorBox text={action.error} />
      <Button variant="primary" disabled={!valid || action.busy} onClick={() => action.run(create)}>
        {action.busy ? 'Creating snapshot…' : 'Create snapshot in Dev'}
      </Button>
    </div>
  )
}

export function PublishedRegistration({ splitDatasetId }: { splitDatasetId?: string }) {
  const { db, p, replace, notify } = useWorkspace(),
    [receipt, setReceipt] = useState<ReturnType<typeof validateReceipt>>(),
    a = useAction()
  const [raw, setRaw] = useState<unknown>()
  const [autoRegister, setAutoRegister] = useState(p.monthlySnapshotSync ?? true)
  const [exampleOpen, setExampleOpen] = useState(false)
  const builtIn =
    Object.hasOwn(activeBinding('dev').horizons, p.id) && matchesBinding(resourcesFor(p, 'dev'), activeBinding('dev'))
  function inspect(input: unknown) {
    const parsed = validateReceipt(input, p)
    if (
      splitDatasetId &&
      ('gcs-dataset-' + parsed.dataset.sha256 !== splitDatasetId || !parsed.assignments.length)
    )
      throw Error('Import a receipt with audited assignments for the selected snapshot.')
    setReceipt(parsed)
    setRaw(input)
  }
  useEffect(() => {
    let active = true
    if (db.mode === 'live' && builtIn && !splitDatasetId)
      void a.run(async () => {
        const value = await loadBundledReceipt(p.id)
        if (active) inspect(value)
      })
    return () => {
      active = false
    }
  }, [p.id, db.mode, builtIn, splitDatasetId])
  const registerButton = receipt && (
    <Button
      variant="primary"
      icon={FileCheck2}
      disabled={a.busy}
      onClick={() =>
        a.run(async () => {
          const dataset = await transaction((d) => {
            const project = byId(d.projects, p.id)
            const snapshot = registerReceipt(d, project, raw)
            if (
              !splitDatasetId &&
              !receipt.snapshot.source_snapshot &&
              receipt.snapshot.root ===
                'gs://' + activeBinding('dev').dataBucket + '/hospitalization-30d'
            )
              project.monthlySnapshotSync = autoRegister
            return snapshot
          })
          notify(receipt.assignment_pending || 'GCS snapshot and split assignments registered.')
          if ((splitDatasetId || db.mode === 'live') && !receipt.assignment_pending) {
            const preferred =
              receipt.assignments.find((assignment) => assignment.method === 'patient_time') ??
              receipt.assignments[0]
            replace({ type: 'split', datasetId: dataset.id, assignmentId: 'gcs-split-' + preferred.id })
          } else if (dataset.published?.initialPatientRule && receipt.assignment_pending) {
            replace({ type: 'split', datasetId: dataset.id })
          } else replace({ type: 'dataset', id: dataset.id })
        })
      }
    >
      {splitDatasetId
        ? 'Import and review holdout'
        : db.mode === 'live' && !receipt.assignment_pending
          ? 'Use dataset and review holdout'
          : 'Register GCS Snapshot'}
    </Button>
  )
  return (
    <div className="stack">
      {db.mode === 'live' && registerButton}
      <Note>
        Ingestion writes the Parquet files to GCS. Registration imports a published receipt with the
        exact object generations, split membership manifests, and the publisher’s overlap checks.
      </Note>
      <details onToggle={(e) => setExampleOpen(e.currentTarget.open)}>
        <summary>View example GCS manifest</summary>
        {exampleOpen && <ManifestExample />}
      </details>
      {!builtIn && !splitDatasetId && (
        <details>
          <summary>How do I produce a receipt for this project?</summary>
          <div className="stack">
            <p>
              Your data publisher writes the receipt and a <code>model-lifecycle-model-inputs/v1</code> manifest in the
              same format as the example. From the app folder, one command copies both files into{' '}
              <code>public/datasets/dev/projects/{p.id}/</code>, checks them and applies the project. If the check
              fails, nothing is changed. Then import the same receipt here.
            </p>
            <Snippet
              label="Add the publication"
              code={`python3 infra/platform/bindings.py --onboard ${p.id} \\\n  --registration path/to/registration.json \\\n  --model-inputs path/to/model-inputs.json`}
            />
            <p className="muted">
              Restart the app server afterwards so managed training sees the new project.{' '}
              <a className="text-link" target="_blank" rel="noreferrer"
                href="https://github.com/bswrundquist/model-lifecycle/blob/main/docs/training-pipelines.md#add-a-model-project-to-managed-training">
                Full steps
              </a>{' · '}
              <a className="text-link" target="_blank" rel="noreferrer"
                href="https://github.com/bswrundquist/model-lifecycle/blob/main/data/README.md#ingest-the-next-batch">
                Publisher workflow
              </a>
            </p>
          </div>
        </details>
      )}
      {builtIn && !splitDatasetId && (
        <div>
          <Button
            icon={DatabaseIcon}
            disabled={a.busy}
            onClick={() =>
              a.run(async () => {
                setReceipt(undefined)
                inspect(await loadBundledReceipt(p.id))
              })
            }
          >
            {p.horizon === 30 ? 'Load six-month GCS dataset' : `Load ${p.horizon}-day GCS dataset`}
          </Button>
        </div>
      )}
      <Field
        label="Registration receipt (.json)"
        help={'Import a model-lifecycle-gcs/v1 receipt for ' + p.id + ', target ' + p.target + ', horizon ' + p.horizon + ' days.'}
      >
        <input
          type="file"
          disabled={a.busy}
          accept=".json,application/json"
          onChange={(e) => {
            const file = e.target.files?.[0]
            setReceipt(undefined)
            if (file) void a.run(async () => inspect(JSON.parse(await file.text())))
          }}
        />
      </Field>
      {receipt && (
        <>
          <KeyValues
            rows={[
              ['Dataset', receipt.snapshot.dataset_name ?? 'Patient observations'],
              ['Definition', 'v' + (receipt.snapshot.dataset_definition_version ?? 1)],
              ['GCS data', <ArtifactPath value={receipt.snapshot.root + '/model_data/'} />],
              [
                'Observation dates',
                receipt.snapshot.profile.start + ' – ' + receipt.snapshot.profile.end,
              ],
              ['Parquet partitions', receipt.snapshot.objects.length],
              [
                'Rows / unique patients',
                receipt.snapshot.profile.rows.toLocaleString() +
                  ' / ' +
                  receipt.snapshot.profile.patients.toLocaleString(),
              ],
              ['Target', receipt.snapshot.target_definition],
              ['Input features', receipt.snapshot.features.join(', ')],
              ['Outcomes observed through', receipt.snapshot.labels_through],
              [
                'Saved assignments',
                receipt.assignments.map((s) => methodNames[s.method]).join(' · ') ||
                  receipt.assignment_pending ||
                  'Awaiting a split',
              ],
            ]}
          />
          {!splitDatasetId &&
            !receipt.snapshot.source_snapshot &&
            receipt.snapshot.root ===
              'gs://' + activeBinding('dev').dataBucket + '/hospitalization-30d' && (
              <label className="check">
                <input
                  type="checkbox"
                  checked={autoRegister}
                  onChange={(e) => setAutoRegister(e.target.checked)}
                />
                Automatically register a snapshot after each completed delivery (daily, weekly, monthly,
                or irregular).
              </label>
            )}
          {receipt.assignment_pending && <Note>{receipt.assignment_pending}</Note>}
          {db.mode === 'live' && builtIn && !receipt.assignment_pending && (
            <p className="muted">
              Next, choose which patients to reserve for evaluation and review their counts.
            </p>
          )}
        </>
      )}
      <ErrorBox text={a.error} />
      {db.mode === 'demo' && receipt && <div className="form-footer">{registerButton}</div>}
    </div>
  )
}

const windowText = (count: { first_date: string; last_date: string }) =>
  count.first_date === count.last_date ? count.first_date : count.first_date + ' to ' + count.last_date

export function PublishedHoldout({
  dataset,
  assignmentId,
}: {
  dataset: Dataset
  assignmentId?: string
}) {
  const { db, p, page, replace, show, go, close, notify } = useWorkspace()
  const action = useAction()
  const policy = activePolicy(db, p)
  const current = db.evaluations.find((e) => e.id === policy.evaluationId)
  const input = activeBinding('dev').horizons[p.id]
  const options = db.assignments.flatMap((a) => {
    if (a.datasetId !== dataset.id || !a.publishedAudit) return []
    const config = byId(db.definitions, a.definitionId).config
    return config.strategy === 'registered' && config.method !== 'time' ? [{ a, config }] : []
  })
  const preferred =
    options.find(({ a }) => a.id === assignmentId) ??
    options.find(({ a }) => a.id === current?.assignmentId) ??
    options.find(({ a }) => a.manifest === input?.assignment.uri) ??
    options.find(({ config }) => config.method === 'patient_time') ??
    options[0]
  const [id, choose] = useState(preferred?.a.id)
  const selected = options.find(({ a }) => a.id === id) ?? preferred
  if (!selected) {
    const chronological = db.assignments.find(a => a.projectId === p.id && a.datasetId === dataset.id && a.publishedAudit)
    if (chronological) {
      const config = byId(db.definitions, chronological.definitionId).config
      if (config.strategy === 'registered' && config.method === 'time') return (
        <div className="stack">
          <h3>Chronological holdout</h3>
          <p>This publication uses separate date windows. A patient can have observations in more than one window.</p>
          <PublishedMembership assignment={chronological} config={config} />
          <Button variant="primary" onClick={() => show({ type: 'evaluation', assignmentId: chronological.id })}>
            Set up evaluation with this split
          </Button>
        </div>
      )
    }
  }
  if (!selected && dataset.published?.initialPatientRule)
    return (
      <div className="stack">
        <h3>Split by patient ID</h3>
        <p>
          Fit models on training patients, choose candidates on validation patients, and reserve the
          holdout for final comparisons. Every eligible visit for one patient stays in the same group.
        </p>
        <CustomPatientPolicy
          dataset={dataset}
          config={dataset.published.initialPatientRule}
          choose={choose}
          first
        />
      </div>
    )
  if (!selected)
    return (
      <div className="stack">
        <Note>
          {dataset.published?.assignmentPending || 'This snapshot needs an audited patient split.'}
        </Note>
        <Button onClick={() => show({ type: 'register', splitDatasetId: dataset.id })}>
          Import a split receipt
        </Button>
      </div>
    )
  const { a, config } = selected
  const isActive = current?.assignmentId === a.id
  const bound =
    a.manifest === input?.assignment.uri &&
    a.generation === input.assignment.generation &&
    matchesBinding(resourcesFor(p, 'dev'), activeBinding('dev'))
  async function useHoldout() {
    const canTrain = await transaction((draft) => {
      const project = byId(draft.projects, p.id)
      activatePatientHoldout(draft, project, a.id, policy.id)
      return trainingCapability(draft, project).ready
    })
    notify('Patient holdout selected for model comparisons.')
    if (canTrain) reviewTraining()
    else replace({ type: 'assignment', id: a.id })
  }
  function reviewTraining() {
    if (page === 'training') close()
    else go('training')
  }
  return (
    <div className="stack">
      <Field label="Patient holdout method">
        <select value={a.id} onChange={(e) => choose(e.target.value)}>
          {options.map(({ a, config }) => (
            <option key={a.id} value={a.id}>
              {methodNames[config.method]} · {config.patientShares[2]}% holdout · v{a.version}
            </option>
          ))}
        </select>
      </Field>
      <p>
        Group all visits by patient ID. Use {config.patientShares[0]}% of patients to fit models,{' '}
        {config.patientShares[1]}% to choose candidates, and reserve {config.patientShares[2]}% to
        compare finished models. Reuse the rule on new snapshots to keep returning patients in their
        group.
        {config.method === 'patient_time' && a.publishedAudit && (
          <>
            {' '}Each group also has its own date window, so models are always tested on later dates than they
            learned from: training {windowText(a.publishedAudit.counts.training)}, validation{' '}
            {windowText(a.publishedAudit.counts.validation)} and held-out{' '}
            {windowText(a.publishedAudit.counts.held_out_evaluation)}.
          </>
        )}
      </p>
      <PublishedMembership
        assignment={a}
        config={config}
        action={
          <div className="stack">
            {isActive ? (
              <strong>Active comparison holdout</strong>
            ) : (
              current && <Note>Selecting this split changes the holdout for future comparisons.</Note>
            )}
            {db.mode === 'live' && (
              <small>
                {bound
                  ? 'This split is published for managed Dev training.'
                  : 'Use an external pipeline to train with this split.'}
              </small>
            )}
            <ErrorBox text={action.error} />
            <div className="actions wrap">
              {isActive ? (
                <Button
                  variant="primary"
                  onClick={() =>
                    trainingCapability(db, p).ready ? reviewTraining() : replace({ type: 'assignment', id: a.id })
                  }
                >
                  {trainingCapability(db, p).ready ? 'Review training' : 'View saved assignment'}
                </Button>
              ) : (
                <Button variant="primary" disabled={action.busy} onClick={() => action.run(useHoldout)}>
                  Use this holdout
                </Button>
              )}
            </div>
          </div>
        }
      />
      <details>
        <summary>Define different patient percentages</summary>
        <CustomPatientPolicy key={a.id} dataset={dataset} config={config} choose={choose} />
      </details>
      {!bundledHorizon(p.id) && (
        <Button onClick={() => show({ type: 'register', splitDatasetId: dataset.id })}>
          Import another split receipt
        </Button>
      )}
    </div>
  )
}

function CustomPatientPolicy({
  dataset,
  config,
  choose,
  first = false,
}: {
  dataset: Dataset
  config: PublishedConfig
  choose: (id: string) => void
  first?: boolean
}) {
  const { db, p, notify, show } = useWorkspace()
  const action = useAction()
  const dev = activeBinding('dev'),
    input = dev.horizons[p.id]
  const baseline = db.assignments.find(
    (a) => a.datasetId === dataset.id && a.manifest === input?.assignment.uri,
  )
  const baseRule =
    dataset.published?.initialPatientRule ??
    (baseline && byId(db.definitions, baseline.definitionId).config)
  const bundledSnapshot =
    bundledHorizon(p.id) === p.horizon && dataset.target === 'hospitalized_' + p.horizon + 'd' && input &&
    (dataset.id === 'gcs-dataset-' + input.dataset.sha256 ||
      dataset.published?.sourceSnapshot?.sha256 === input.dataset.sha256)
  const canPublish =
    db.mode === 'live' && bundledSnapshot &&
    matchesBinding(resourcesFor(p, 'dev'), dev) &&
    baseRule?.strategy === 'registered' &&
    config.patientSalt === baseRule.patientSalt &&
    roleKeys.every((r) => config.windows[r].join() === baseRule.windows[r].join())
  const [validation, setValidation] = useState(String(config.patientShares[1]))
  const [held, setHeld] = useState(String(config.patientShares[2]))
  const basisPoints = (share: string) =>
    /^\d{1,2}(?:\.\d{1,2})?$/.test(share) ? Math.round(Number(share) * 100) : 0
  const val = basisPoints(validation),
    holdout = basisPoints(held),
    train = 10000 - val - holdout
  const valid = val > 0 && holdout > 0 && train > 0
  const policy = {
    schema_version: 1,
    prediction_horizon_days: config.horizon,
    patient_salt: config.patientSalt,
    training_basis_points: train,
    validation_basis_points: val,
    windows: config.windows,
  }
  async function publish() {
    const existing = db.assignments.find((a) => {
      if (a.datasetId !== dataset.id) return false
      const rule = byId(db.definitions, a.definitionId).config
      return (
        rule.strategy === 'registered' &&
        rule.method === config.method &&
        rule.patientSalt === config.patientSalt &&
        roleKeys.every((r) => rule.windows[r].join() === config.windows[r].join()) &&
        rule.patientShares[0] === train / 100 &&
        rule.patientShares[1] === val / 100
      )
    })
    if (existing) {
      choose(existing.id)
      notify('Reusing the saved assignment with these patient percentages.')
      return
    }
    const query = new URLSearchParams({
      project: p.id,
      dataset: dataset.id,
      binding: dev.revision,
      validation: String(val),
      held: String(holdout),
    })
    const raw = await pipelineRequest<unknown>('/api/patient-holdout?' + query, undefined, 'POST')
    const receipt = validateReceipt(raw, p)
    if (
      receipt.dataset.sha256 !== dataset.id.slice('gcs-dataset-'.length) ||
      receipt.policy.training_basis_points !== train ||
      receipt.policy.validation_basis_points !== val
    )
      throw Error('Published membership differs from the requested split.')
    const assignment = receipt.assignments.find((split) => split.method === config.method)
    if (!assignment)
      throw Error(receipt.assignment_pending || 'The publisher returned no assignment for the selected split method.')
    await transaction((draft) => {
      registerReceipt(draft, byId(draft.projects, p.id), raw)
    })
    choose('gcs-split-' + assignment.id)
    notify('New split published. Review its patient counts before selecting it.')
  }
  const root = dataset.manifest.split('/datasets/')[0]
  const quotedRoot = "'" + root.replaceAll("'", "'\"'\"'") + "'"
  return (
    <div className="stack">
      {!first && (
        <p>
          A new split version can move patients between groups. Train fresh candidates on that version
          before comparing them. Keep the current rule to preserve patient groups across deliveries.
        </p>
      )}
      <div className="form-grid">
        <Field label="Validation patients (%)">
          <input
            type="number"
            min="0.01"
            max="99.98"
            step="0.01"
            value={validation}
            onChange={(e) => setValidation(e.target.value)}
          />
        </Field>
        <Field label="Holdout patients (%)">
          <input
            type="number"
            min="0.01"
            max="99.98"
            step="0.01"
            value={held}
            onChange={(e) => setHeld(e.target.value)}
          />
        </Field>
      </div>
      <p role="status">
        {valid
          ? 'Remaining for training: ' + train / 100 + '%'
          : 'Leave a positive share for all three groups. Use up to two decimal places.'}
      </p>
      {canPublish ? (
        <>
          <Note>
            Managed Vertex AI training in Dev runs on the project’s bound split. Activating a custom
            percentage split switches training for this project to external pipelines (via{' '}
            <strong>Import pipeline report</strong>) until you switch back.
          </Note>
          <p>
            Publish a new assignment in Dev Cloud Storage, then review its patient counts. The current
            comparison holdout stays active until you choose another.
          </p>
          <ErrorBox text={action.error} />
          <Button disabled={!valid || action.busy} onClick={() => action.run(publish)}>
            {action.busy ? 'Publishing split…' : 'Publish split in Dev'}
          </Button>
        </>
      ) : (
        <>
          <p>
            {bundledSnapshot
              ? 'Download the policy and use the dataset reference from your original registration receipt. Run the publisher from the app directory, then import the resulting split receipt.'
              : 'Give the policy and original registration receipt to your dataset publisher. Have them publish audited patient groups for this frozen snapshot, target and horizon, then import their split receipt.'}
          </p>
          <Button
            disabled={!valid}
            onClick={() => downloadJson(JSON.stringify(policy, null, 2), 'patient-policy.json')}
          >
            Download split policy
          </Button>
          {bundledSnapshot && <pre tabIndex={0}>
            {'jq .dataset registration-receipt.json > snapshot-ref.json\nuv run data/manage.py --root ' +
              quotedRoot +
              ' --horizon ' + p.horizon +
              ' split --dataset snapshot-ref.json --policy patient-policy.json --out split-receipt.json'}
          </pre>}
          <Button onClick={() => show({ type: 'register', splitDatasetId: dataset.id })}>
            Import published split receipt
          </Button>
        </>
      )}
    </div>
  )
}

/** Copy-ready commands that fetch the exact held-out membership by object generation. */
function HeldOutCommands({ assignment, rows, patients }: { assignment: Assignment; rows: number; patients: number }) {
  const { p } = useWorkspace()
  const manifest = assignment.manifest + '#' + assignment.generation
  const root = assignment.manifest.slice(0, assignment.manifest.indexOf('/assignments/'))
  const url = receiptUrlFor(p.id, assignment.manifest)
  const receipt = url ? 'public' + url : undefined
  const download = `MANIFEST='${manifest}'
MEMBERS=$(gcloud storage cat "$MANIFEST" | python3 -c 'import json, sys; print(next(o["uri"] + "#" + o["generation"] for o in json.load(sys.stdin)["objects"] if o["split"] == "held_out_evaluation"))')
gcloud storage cp "$MEMBERS" held-out-members.parquet`
  return (
    <div className="snippet-list">
      <p>
        The assignment manifest lists one Parquet file per role. The <code>held_out_evaluation</code> file holds the
        exact patient IDs and prediction dates for this comparison: {rows.toLocaleString()} rows for{' '}
        {patients.toLocaleString()} patients. Score every model on this assignment version so the comparisons stay
        fair.
      </p>
      <Snippet label="Download the held-out patient IDs" code={download}>
        Uses your gcloud login. Each file is read at its pinned generation, so you get exactly the rows the app
        compares.
      </Snippet>
      {receipt && (
        <Snippet
          label="Held-out rows with features and labels"
          code={`uv run data/manage.py --root ${root} read-split \\
  --release ${receipt} \\
  --strategy patient_time --split held_out_evaluation \\
  --out held-out-${p.id}.parquet`}
        >
          Run from the app folder. Use <code>--split training</code> or <code>validation</code> for the other roles.
        </Snippet>
      )}
      <a href={'https://console.cloud.google.com/storage/browser/_details/' +
        assignment.manifest.slice(5).split('/').map(encodeURIComponent).join('/') +
        '?generation=' + encodeURIComponent(assignment.generation)} target="_blank" rel="noreferrer">
        Open membership manifest in Cloud Storage
      </a>
    </div>
  )
}

export function PublishedMembership({
  assignment,
  config,
  action,
}: {
  assignment: Assignment
  config: PublishedConfig
  action?: ReactNode
}) {
  const audit = assignment.publishedAudit!
  return (
    <div className="stack">
      <h3>Published partition audit</h3>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Membership</th>
              <th>Dates used</th>
              <th>Rows</th>
              <th>Patients</th>
              <th>Positive labels</th>
            </tr>
          </thead>
          <tbody>
            {roleKeys.map((r, i) => {
              const s = audit.counts[r]
              return (
                <tr key={r}>
                  <td>{partitions[i]}</td>
                  <td>
                    {s.first_date} – {s.last_date}
                  </td>
                  <td>{s.rows.toLocaleString()}</td>
                  <td>{s.patients.toLocaleString()}</td>
                  <td>{s.positives.toLocaleString()}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <Note>
        {config.method === 'patient_time'
          ? 'Each included observation matches both its patient group and its chronological window.'
          : config.method === 'patient'
            ? 'Every included observation for a patient has the same role.'
            : 'Chronological windows permit patients to recur in later periods.'}{' '}
        Shared observation keys across partitions: {audit.row_key_overlap}. Training and held-out
        evaluation share {audit.shared_patients.training__held_out_evaluation} patients. Validation and
        held-out evaluation share {audit.shared_patients.validation__held_out_evaluation} patients.
      </Note>
      {action}
      {config.method !== 'time' && (
        <details>
          <summary>Where are the held-out patient IDs?</summary>
          <HeldOutCommands
            assignment={assignment}
            rows={audit.counts.held_out_evaluation.rows}
            patients={audit.counts.held_out_evaluation.patients}
          />
        </details>
      )}
      {audit.excluded_rows > 0 && (
        <details>
          <summary>{audit.excluded_rows.toLocaleString()} excluded rows</summary>
          <KeyValues
            rows={audit.exclusions.map((ex) => [
              ex.reason.replaceAll('_', ' '),
              ex.len.toLocaleString(),
            ])}
          />
        </details>
      )}
    </div>
  )
}
