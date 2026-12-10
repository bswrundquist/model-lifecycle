import { useEffect, useState } from 'react'
import { Activity, Database, GitCompareArrows, Network, Workflow } from 'lucide-react'
import type { Project } from '../domain/types'
import { trainingCapability } from '../domain/preflight'
import { handoffStatus, projectHandoffs } from '../domain/environments'
import { pendingChallengers } from '../domain/releases'
import type { FeedMonitoring } from '../domain/sourceData'
import { monitoringUrl, prodMonitoring } from '../domain/sourceData'
import { modelInputStatus, monitoredModel } from '../domain/modelMonitoring'
import { recordPath } from './recordLinks'
import { useWorkspace } from './workspace'
import './training-workflow.css'

/** The latest Prod monitoring report, or undefined while loading or when the local API is unavailable. */
function useProdMonitoring() {
  const [report, setReport] = useState<FeedMonitoring>()
  useEffect(() => {
    let live = true
    void prodMonitoring().then((value) => { if (live) setReport(value) })
    return () => { live = false }
  }, [])
  return report
}

type InputStatus = ReturnType<typeof modelInputStatus> | undefined

function monitorStatus(report: FeedMonitoring | undefined, inputs: InputStatus): string {
  const summary = report?.summary
  if (!summary) return 'Prod source feed drift and quality'
  const month = new Date(summary.month + '-01T00:00:00Z').toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })
  // The model's own inputs come first; they are judged only on features this project's model uses.
  // Findings from an earlier month are never shown under the latest month's date.
  const current = inputs && !inputs.stale ? inputs : undefined
  if (current?.drifted.length) return 'Champion input drift: ' + current.drifted.join(', ') + ' · ' + month
  if (summary.drifted.length) return 'Drift in ' + summary.drifted.join(', ') + ' · ' + month
  if (summary.modelInputs === 'gap' || inputs?.stale) return 'Champion inputs not checked · ' + month + ' history incomplete'
  if (summary.quality.length || summary.volume !== 'ok') return 'Volume or quality to investigate · ' + month
  if (current?.watch.length) return 'Watch champion input ' + current.watch.join(', ') + ' · ' + month
  if (summary.watch.length) return 'Watch ' + summary.watch.join(', ') + ' · ' + month
  return 'Prod source feeds stable · ' + month
}

const severity = ['stable', 'watch', 'investigate', 'drift'] as const

export function TrainingWorkflow({ members }: { members?: Project[] }) {
  const { db, p, go } = useWorkspace()
  const monitoring = useProdMonitoring()
  const feeds = monitoring?.summary
  const preference = 'ml.training-project.' + db.mode + '.' + p.family
  const [selectedId, setSelectedId] = useState(() => members ? sessionStorage.getItem(preference) ?? p.id : p.id)
  const project = members?.find(({ id }) => id === selectedId) ?? p
  const base = '#/' + encodeURIComponent(project.id) + '/'
  const model = monitoring?.modelInputs ? monitoredModel(db, project) : undefined
  const inputs: InputStatus = model && monitoring?.modelInputs ? modelInputStatus(monitoring.modelInputs, model.features, feeds?.month) : undefined
  // Inputs held back by a missing month need a look, whatever an earlier month showed, even when no month
  // could be rebuilt at all. Too little history is expected for a new series and stays quiet.
  const held = feeds?.modelInputs === 'gap' || Boolean(inputs?.stale)
  const inputLevel: (typeof severity)[number] = held ? 'investigate' : inputs?.status ?? 'stable'
  const alert = feeds && [feeds.status, inputLevel].reduce((a, b) => (severity.indexOf(b) > severity.indexOf(a) ? b : a))
  const capability = trainingCapability(db, project)
  const split = capability.assignment
  const hasData = db.datasets.some(dataset => dataset.projectId === project.id)
  const dataStatus = split ? split.name + ' · v' + split.version
    : hasData ? 'Choose a holdout' : 'Register the first dataset'
  const external = db.mode === 'live' && (capability.nextStep === 'external' ||
    Boolean(split && split.id !== capability.boundSplit))
  const pending = pendingChallengers(db, project.id)
  const latest = projectHandoffs(db, project.id).find(handoff =>
    handoff.champion.champion_revision === project.revision && handoff.champion.model_version_id === project.championId)
  const release = latest?.stage === 'prod' && !latest.release && latest.evaluation?.outcome === 'passed' ? 'Prod passed · awaiting release'
    : latest ? handoffStatus(latest, db)
    : project.championId ? 'Review Dev champion for QA' : 'Awaiting a Dev champion'
  return (
    <section className="training-workflow card" aria-labelledby="training-workflow-heading">
      <header>
        <h2 id="training-workflow-heading">Model lifecycle</h2>
        {members && members.length > 1 && (
          <label>
            Model project
            <select value={project.id} onChange={event => {
              setSelectedId(event.target.value)
              sessionStorage.setItem(preference, event.target.value)
            }}>
              {members.map(member => (
                <option key={member.id} value={member.id}>
                  {member.outcome ?? member.name} · {member.horizon} days
                </option>
              ))}
            </select>
          </label>
        )}
      </header>
      <nav aria-label="Project workflow">
        <a href={base + 'data'}>
          <Database aria-hidden="true" />
          <span><strong>Data &amp; split</strong><small>{dataStatus}</small></span>
        </a>
        {external ? <button onClick={() => go('models', project.id, { type: 'submit' })}>
          <Network aria-hidden="true" />
          <span><strong>Import trained model</strong><small>Use an external pipeline report</small></span>
        </button> : <a href={base + 'pipelines/train'}>
          <Network aria-hidden="true" />
          <span><strong>Train models</strong><small>{db.mode === 'demo' ? 'Rehearse a training result' : 'Review a Dev pipeline'}</small></span>
        </a>}
        <a href={pending.length === 1 ? recordPath(project.id, { type: 'release', id: pending[0].id }) : base + 'models'}>
          <GitCompareArrows aria-hidden="true" />
          <span><strong>Evaluate models</strong><small>{pending.length ? pending.length + (pending.length === 1 ? ' candidate to review' : ' candidates to review')
            : project.championId ? 'Inspect scores and decisions' : 'Awaiting a candidate'}</small></span>
        </a>
        <a href={base + 'promotion'}>
          <Workflow aria-hidden="true" />
          <span><strong>Promotion</strong><small>{release}</small></span>
        </a>
        <a href={monitoringUrl(project.id)}>
          <Activity aria-hidden="true" />
          <span><strong>Monitor</strong><small className={alert && alert !== 'stable' ? 'monitor-alert ' + alert : undefined}>{monitorStatus(monitoring, inputs)}</small></span>
        </a>
      </nav>
    </section>
  )
}
