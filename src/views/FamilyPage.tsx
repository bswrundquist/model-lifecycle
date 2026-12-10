import { TrainingWorkflow } from '../components/TrainingWorkflow'
import { useEffect, useState } from 'react'
import './family.css'
import {
  ArrowUpRight,
  Box,
  Boxes,
  ChartNoAxesColumn,
  ClipboardCheck,
  GitBranch,
  Layers3,
  Plus,
} from 'lucide-react'
import {
  handoffStatus,
  projectHandoffs,
  sourceForStage,
  type Destination,
} from '../domain/environments'
import { referenceMeasurement, type VerificationState } from '../domain/verification'
import { stageName } from '../domain/cloud'
import { ModelAction } from '../components/ModelAction'
import { RecordLink } from '../components/RecordLink'
import { recordPath } from '../components/recordLinks'
import { Button, fmtDate, selectionScore } from '../components/ui'
import { useWorkspace } from '../components/workspace'
import { decisionKind, decisionPopulation, evidenceLabel } from '../domain/evidence'
import { evaluationPredictors, projectLabel } from '../domain/families'
import { pendingChallengers } from '../domain/releases'
import { selectedBy, type Environment, type Model, type Project } from '../domain/types'
import { workspaceUrl } from '../domain/store'

function PredictorColumns({ projects }: { projects: Project[] }) {
  const { db } = useWorkspace()
  const groups = evaluationPredictors(db, projects)
  if (!groups.length) return null
  const label = (days: number[]) => days.map((d) => d + (d === 1 ? ' day' : ' days')).join(', ')
  const [first] = groups
  return (
    <details className="family-predictors">
      <summary>
        {groups.length === 1
          ? first.columns.length +
            (first.horizons.length > 1 ? ' shared predictor ' : ' predictor ') +
            (first.columns.length === 1 ? 'column' : 'columns')
          : 'Predictor columns by horizon'}
        {groups.length === 1 && <span> · {label(first.horizons)}</span>}
      </summary>
      <p>From each horizon’s active evaluation dataset.</p>
      {groups.map(({ columns, horizons }) => (
        <div key={horizons.join(',')}>
          {groups.length > 1 && <strong>{label(horizons)}</strong>}
          <ul aria-label={'Predictor columns for ' + label(horizons)}>
            {columns.map((column) => (
              <li key={column}>
                <code>{column}</code>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </details>
  )
}

function ProjectCell({ project }: { project: Project }) {
  return (
    <th scope="row">
      <a className="family-project-link" href={'#/' + encodeURIComponent(project.id) + '/overview'}>
        {projectLabel(project)}
      </a>
      <small className="family-project-target">
        {project.horizon} {project.horizon === 1 ? 'day' : 'days'} · <code>{project.target}</code>
      </small>
    </th>
  )
}

function HandoffRow({ project, stage }: { project: Project; stage: Destination }) {
  const { db } = useWorkspace()
  const handoff = projectHandoffs(db, project.id).find((item) => item.stage === stage)
  const model =
    handoff &&
    db.models.find((m) => m.id === handoff.champion.model_version_id && m.projectId === project.id)
  return (
    <tr>
      <ProjectCell project={project} />
      <td data-label="Pinned revision">
        {handoff ? (
          <>
            <strong>Revision {handoff.champion.champion_revision}</strong>
            <small>{model?.name ?? handoff.champion.pipeline_model_version_id}</small>
          </>
        ) : (
          <span className="muted">No {stageName[stage]} handoff yet</span>
        )}
      </td>
      <td data-label="Handoff status">
        {handoff ? (
          <>
            <strong>{handoffStatus(handoff, db)}</strong>
            <small>{fmtDate(handoff.createdAt, true)}</small>
          </>
        ) : (
          <span className="muted">
            {sourceForStage(db, project, stage)
              ? 'Source revision available'
              : stage === 'qa'
                ? 'Awaiting eligible Dev champion'
                : 'Awaiting verified QA handoff'}
          </span>
        )}
      </td>
      <td data-label="Next step" className="family-work">
        {handoff ? (
          <RecordLink
            projectId={project.id}
            record={{ type: 'environmentHandoff', id: handoff.id }}
          >
            Inspect handoff
          </RecordLink>
        ) : (
          <a href={'#/' + encodeURIComponent(project.id) + '/promotion'}>Review release path</a>
        )}
      </td>
    </tr>
  )
}

function HorizonRow({ project, pending }: { project: Project; pending: Model[] }) {
  const { db } = useWorkspace()
  const base = '#/' + encodeURIComponent(project.id)
  const champion = db.models.find((m) => m.projectId === project.id && m.id === project.championId)
  const decision = champion && selectedBy(db, champion.id)
  const counts = decision && decisionPopulation(db, decision).counts
  const snapshots = db.datasets.filter((d) => d.projectId === project.id).length
  return (
    <tr>
      <ProjectCell project={project} />
      <td data-label="Dev champion">
        {champion ? (
          <>
            <strong>{champion.name}</strong>
            <small>Revision {project.revision}</small>
            {decision && (
              <a
                className="decision-link"
                href={recordPath(project.id, { type: 'decision', id: decision.id })}
                aria-label={`View decision for ${project.horizon}-day ${project.outcome ?? project.name} from ${fmtDate(decision.at, true)}`}
              >
                View decision · {fmtDate(decision.at, true)}
              </a>
            )}
          </>
        ) : (
          <span className="muted">No champion yet</span>
        )}
      </td>
      <td data-label="Held-out score">
        {decision ? (
          <>
            <strong>
              <span className="family-score" title={String(decision.score)}>
                {selectionScore(decision.score)}
              </span>{' '}
              {decision.policy.label}
            </strong>
            <small>
              {evidenceLabel(decisionKind(decision))}
              {counts && ' · ' + counts.rows.toLocaleString() + ' patient-days'}
            </small>
            {counts && (
              <small>
                {counts.patients.toLocaleString()} patients · {counts.positives.toLocaleString()}{' '}
                positives
              </small>
            )}
          </>
        ) : (
          <>
            <span aria-hidden="true" className="muted">
              —
            </span>
            <span className="sr-only">No selection score</span>
          </>
        )}
      </td>
      <td data-label="Next step" className="family-work">
        <span>
          {pending.length
            ? pending.length +
              (pending.length === 1 ? ' pending challenger' : ' pending challengers')
            : champion
              ? 'No pending challengers'
              : snapshots
                ? snapshots + (snapshots === 1 ? ' registered snapshot' : ' registered snapshots')
                : 'No Dev snapshot registered'}
        </span>
        {pending.length ? (
          <RecordLink projectId={project.id} record={{ type: 'release', id: pending[0].id }}>
            {pending.length === 1 ? 'Review challenger' : 'Review latest challenger'}
          </RecordLink>
        ) : champion ? (
          <a href={base + '/promotion'}>View promotion</a>
        ) : (
          <ModelAction project={project} />
        )}
      </td>
    </tr>
  )
}

function ReferenceRun({ project }: { project: Project }) {
  const [state, setState] = useState<{ detail: string; score?: number }>({
    detail: 'Reading measurement…',
  })
  useEffect(() => {
    const controller = new AbortController()
    async function read() {
      try {
        const response = await fetch(
          '/api/model-verification?project=' + encodeURIComponent(project.id),
          {
            headers: { 'X-Model-Lifecycle': 'workspace' },
            signal: controller.signal,
          },
        )
        if (!response.ok) throw Error()
        const { record }: VerificationState = await response.json()
        if (record?.binding.modelProject !== project.id || record.measurement.metric !== 'roc_auc')
          throw Error()
        if (!controller.signal.aborted)
          setState({
            detail: record.measurement.rows.toLocaleString() + ' held-out rows',
            score: record.measurement.score,
          })
      } catch {
        if (!controller.signal.aborted) setState({ detail: 'Measurement unavailable' })
      }
    }
    void read()
    return () => controller.abort()
  }, [project.id])
  return (
    <a
      className="reference-run"
      href={'#/' + encodeURIComponent(project.id) + '/verification/reference'}
    >
      <span className="reference-icon">
        <ChartNoAxesColumn size={21} />
      </span>
      <span>
        <strong>{project.horizon}-day reference</strong>
        <small>{state.detail}</small>
      </span>
      <span className="reference-score">
        {state.score !== undefined && (
          <>
            <strong>{selectionScore(state.score)}</strong>
            <small>ROC AUC</small>
          </>
        )}
      </span>
      <ArrowUpRight size={16} aria-hidden="true" />
    </a>
  )
}

export function FamilyPage({
  stage,
  selectStage,
}: {
  stage: Environment
  selectStage: (stage: Environment) => void
}) {
  const { db, p, show } = useWorkspace()
  const members = db.projects.filter((project) => project.family === p.family)
  const outcomes = [...new Set(members.map((project) => project.outcome))].sort()
  const champions = members.filter((project) => project.championId).length
  const pending = new Map(
    members.map((project) => [project.id, pendingChallengers(db, project.id)]),
  )
  const totalPending = [...pending.values()].reduce((sum, list) => sum + list.length, 0)
  const references =
    db.mode === 'live' ? members.filter((project) => referenceMeasurement(project.id)) : []
  const handoffCount = (destination: Destination) =>
    members.filter((project) =>
      db.environmentHandoffs?.some(
        (item) => item.projectId === project.id && item.stage === destination,
      ),
    ).length
  const stages = [
    { key: 'dev', name: 'Development', icon: GitBranch, count: champions, label: 'champion' },
    {
      key: 'qa',
      name: 'Quality assurance',
      icon: ClipboardCheck,
      count: handoffCount('qa'),
      label: 'project with a handoff',
    },
    {
      key: 'prod',
      name: 'Production',
      icon: Box,
      count: handoffCount('prod'),
      label: 'project with a handoff',
    },
  ] as const
  return (
    <div className="family-dashboard">
      <header className="family-banner">
        <div className="family-heading">
          <div>
            <span className="family-kicker">
              <Layers3 size={15} /> Model family
            </span>
            <h1>{p.family}</h1>
            <p>
              {members.length} model {members.length === 1 ? 'project' : 'projects'} ·{' '}
              {totalPending} pending {totalPending === 1 ? 'challenger' : 'challengers'}
            </p>
            <p>{stage === 'dev'
              ? 'Each project predicts an outcome within a time window. Its champion is the selected model, and its held-out score comes from examples set aside before training.'
              : stage === 'qa'
                ? 'Quality assurance tests a specific champion version. Open its handoff to see which version was tested and whether it passed.'
                : 'A production handoff identifies the version that passed quality assurance and gives the production team the files it needs to release it.'}</p>
          </div>
          <Button icon={Plus} onClick={() => show({ type: 'project', family: p.family })}>
            Add outcome or horizon
          </Button>
        </div>
        <div role="group" aria-label="Release stage" className="family-stages">
          {stages.map(({ key, name, icon: Icon, count, label }) => (
            <button
              key={key}
              aria-pressed={stage === key}
              aria-controls="family-release-projects"
              onClick={() => stage !== key && selectStage(key)}
            >
              <span className="stage-glyph">
                <Icon size={20} />
              </span>
              <span className="stage-copy">
                <strong>{name}</strong>
                <small>
                  {count}{' '}
                  {count === 1 ? label : key === 'dev' ? 'champions' : 'projects with handoffs'}
                </small>
              </span>
              <span className="stage-compact">
                <strong>{stageName[key]}</strong>
                <small>
                  {count}{' '}
                  {key === 'dev'
                    ? count === 1
                      ? 'champion'
                      : 'champions'
                    : count === 1
                      ? 'project'
                      : 'projects'}
                </small>
              </span>
            </button>
          ))}
        </div>
      </header>
      {stage === 'dev' && <TrainingWorkflow members={members} />}
      {db.mode === 'live' &&
        stage === 'dev' &&
        champions === 0 &&
        totalPending === 0 &&
        !db.datasets.length &&
        !db.models.length && (
          <div className="live-welcome" role="note">
            <span>
              <strong>New to Model Lifecycle?</strong> Start below to register a Dev dataset, or explore a pre-populated
              workspace with charts, challengers, and Dev → QA → Prod promotion — no cloud setup needed.
            </span>
            <a className="btn secondary small" href={workspaceUrl('demo', '#/hospitalization-30d/overview')}>
              Try interactive demo
            </a>
          </div>
        )}
      <div id="family-release-projects">
        {outcomes.map((outcome) => {
          const projects = members
            .filter((project) => project.outcome === outcome)
            .sort((a, b) => a.horizon - b.horizon || a.name.localeCompare(b.name))
          return (
            <section
              className="card family-outcome"
              key={outcome ?? ''}
              aria-label={outcome ?? 'Models'}
            >
              <div className="family-outcome-heading">
                <h2>{outcome ?? 'Models'}</h2>
                <span>
                  {projects.length} {projects.length === 1 ? 'horizon' : 'horizons'} ·{' '}
                  {stageName[stage]}
                </span>
              </div>
              <div className="table-scroll">
                <table aria-label={(outcome ?? 'Model') + ' horizons'}>
                  <thead>
                    <tr>
                      <th scope="col">Model project</th>
                      <th scope="col">{stage === 'dev' ? 'Dev champion' : 'Pinned revision'}</th>
                      <th scope="col">
                        {stage === 'dev' ? 'Held-out selection score' : 'Handoff status'}
                      </th>
                      <th scope="col">Next step</th>
                    </tr>
                  </thead>
                  <tbody>
                    {projects.map((project) =>
                      stage !== 'dev' ? (
                        <HandoffRow key={project.id} stage={stage} project={project} />
                      ) : (
                        <HorizonRow
                          project={project}
                          pending={pending.get(project.id)!}
                          key={project.id}
                        />
                      ),
                    )}
                  </tbody>
                </table>
              </div>
              {stage === 'dev' && <PredictorColumns projects={projects} />}
            </section>
          )
        })}
      </div>
      {references.length > 0 && (
        <section className="reference-panel" aria-label="Reference runs">
          <div className="reference-heading">
            <Boxes size={20} />
            <div>
              <h2>Reference runs</h2>
              <p>Open an earlier development run to see how its model and score were checked on synthetic data.</p>
            </div>
          </div>
          <div className="reference-list">
            {references.map((project) => (
              <ReferenceRun key={project.id} project={project} />
            ))}
          </div>
        </section>
      )}
    </div>
  )
}
