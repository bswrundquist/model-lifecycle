import { TrainingWorkflow } from '../components/TrainingWorkflow'
import { ChampionInputs } from '../components/ChampionInputs'
import { familyLabel } from '../domain/pipelines'
import { familyPath } from '../domain/families'
import { lazy, Suspense, useState } from 'react'
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  ChartNoAxesCombined,
  ChevronRight,
  Clock3,
  Copy,
  Crown,
  Folder,
  GitCompareArrows,
  Layers3,
  Plus,
  ShieldCheck,
  SlidersHorizontal,
  TrendingUp,
  Workflow,
} from 'lucide-react'
import { useWorkspace } from '../components/workspace'
import {
  Button,
  decisionDelta,
  Empty,
  evName,
  fmtDate,
  IconTile,
  latestDecisions,
  modelName,
  PageTitle,
  selectionScore,
  TextLink,
} from '../components/ui'
import { ChallengerTable } from './Challengers'
import { pendingChallengers, promotionStatus, releaseModels } from '../domain/releases'
import { ModelAction } from '../components/ModelAction'
import { DecisionPopulation } from '../components/DecisionPopulation'
import { projectHandoffs, handoffStatus } from '../domain/environments'
import { stageName } from '../domain/cloud'
import { comparable, decisionKind, evidenceLabel } from '../domain/evidence'
const PerformanceChart = lazy(() =>
  import('../components/charts').then((m) => ({ default: m.PerformanceChart })),
)
import { activePolicy, byId, selectedBy, scoreText, type Decision } from '../domain/types'

export function HistoryList({ list }: { list: Decision[] }) {
  const { db, show, page } = useWorkspace()
  if (!list.length)
    return (
      <Empty
        title="No champion decisions yet"
        message="After a candidate is evaluated, its score and the decision about which model to keep appear here."
      >
        {page === 'decisions' && <ModelAction />}
      </Empty>
    )
  return (
    <div className="history-list">
      {list.map((d) => (
        <button className="history-row" key={d.id} onClick={() => show({ type: 'decision', id: d.id })}>
          <IconTile
            icon={d.outcome === 'Champion updated' ? Crown : ShieldCheck}
            tone={d.outcome === 'Champion updated' ? 'green' : 'slate'}
          />
          <div>
            <strong>{d.outcome}</strong>
            <p>{d.reason}</p>
            <small>
              {fmtDate(d.at, true)} · {evName(db, d.evaluationId)} · Policy v{d.policy.version}
            </small>
          </div>
          <ChevronRight size={16} />
        </button>
      ))}
    </div>
  )
}
export function ActivityFeed({ full = false }: { full?: boolean }) {
  const { db, p, show } = useWorkspace()
  const pending = pendingChallengers(db, p.id)
  const history = latestDecisions(db, p),
    limit = full ? 20 : 3
  return (
    <div className="feed">
      {pending.slice(0, limit).map((m) => (
        <button key={m.id} className="feed-row" onClick={() => show({ type: 'release', id: m.id })}>
          <IconTile icon={Clock3} tone="amber" />
          <div>
            <strong>{promotionStatus(db, p, m.id)}</strong>
            <p>{m.name}</p>
          </div>
        </button>
      ))}
      {history.slice(0, Math.max(0, limit - pending.length)).map((d) => (
        <button key={d.id} className="feed-row" onClick={() => show({ type: 'decision', id: d.id })}>
          <IconTile
            icon={d.outcome === 'Champion updated' ? Crown : ShieldCheck}
            tone={d.outcome === 'Champion updated' ? 'green' : 'slate'}
          />
          <div>
            <strong>{d.outcome}</strong>
            <p>{modelName(db, d.challengerId)}</p>
            <small>
              {fmtDate(d.at)} · {decisionDelta(d)} {d.policy.label}
            </small>
          </div>
        </button>
      ))}
      {!pending.length && !history.length && <Empty title="No activity yet" />}
    </div>
  )
}
function ReleasePath() {
  const { db, p, go, show } = useWorkspace()
  const history = projectHandoffs(db, p.id)
  return (
    <section className="card release-overview">
      <div className="card-heading">
        <h2><Workflow size={18} /> Release path</h2>
        <TextLink onClick={() => go('environments')}>View promotion</TextLink>
      </div>
      <ul>
        <li><span>Dev</span><strong>Selected champion</strong><small>Revision {p.revision}</small></li>
        {(['qa', 'prod'] as const).map((stage) => {
          const handoff = history.find((record) => record.stage === stage)
          return (
            <li key={stage}>
              <span>{stageName[stage]}</span>
              {handoff ? <>
                <TextLink onClick={() => show({ type: 'environmentHandoff', id: handoff.id })}>{handoffStatus(handoff, db)}</TextLink>
                <small>Revision {handoff.champion.champion_revision}</small>
              </> : <strong>No handoff yet</strong>}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

export function Overview() {
  const { db, p, show, go } = useWorkspace(),
    pol = activePolicy(db, p),
    champion = p.championId ? byId(db.models, p.championId) : undefined
  const decision = champion && selectedBy(db, champion.id),
    history = latestDecisions(db, p)
  const evaluation = db.evaluations.find((e) => e.projectId === p.id && e.id === pol.evaluationId)
  const split = db.assignments.find((a) => a.projectId === p.id && a.id === evaluation?.assignmentId)
  const candidates = releaseModels(db, p.id)
    .filter((m) => !m.archived)
    .sort((a, b) => b.createdAt - a.createdAt)
  const [range, setRange] = useState('6')
  const trend = history
    .filter((d) => d.evaluationId === pol.evaluationId && d.policy.metric === pol.metric)
    .slice(0, range === 'all' ? undefined : Number(range))
    .reverse()
  const measured = trend.flatMap((d) => {
    const challenger = d.evidence?.challenger.measurement
    const incumbent = d.evidence?.incumbent?.measurement
    if (decisionKind(d) !== 'measured' || !challenger?.proof) return []
    if (d.previousChampionId && (!incumbent || !comparable(challenger, incumbent))) return []
    return [{ decision: d, measurement: challenger }]
  })
  const basis = measured.at(-1)?.measurement
  const comparableTrend =
    db.mode === 'demo'
      ? trend
      : measured
          .filter((entry) => basis && comparable(basis, entry.measurement))
          .map((entry) => entry.decision)
  const summaryDecision = comparableTrend.at(-1) ?? trend.at(-1)
  const Dir = pol.direction === 'maximize' ? ArrowUp : ArrowDown
  const description = [p.outcome, p.horizon + (p.horizon === 1 ? ' day' : ' days'), p.kind]
    .filter(Boolean)
    .join(' · ')
  const empty =
    !champion &&
    !history.length &&
    !db.models.some((model) => model.projectId === p.id) &&
    !db.datasets.some((dataset) => dataset.projectId === p.id) &&
    !db.experiments.some((experiment) => experiment.projectId === p.id)
  if (empty)
    return (
      <>
        <PageTitle title={p.name} subtitle={description} />
        <TrainingWorkflow />
        <section className="card horizon-empty" aria-label="Model setup">
          <Crown size={24} aria-hidden="true" />
          <h2>No champion yet{db.mode === 'live' ? ' in Dev' : ''}</h2>
          <p>A champion is the version selected for this prediction. Start with a training dataset or import a candidate model to evaluate.</p>
          <ModelAction />
        </section>
      </>
    )
  return (
    <>
      <PageTitle title={p.name} subtitle={description}>
        <ModelAction />
      </PageTitle>
      <TrainingWorkflow />
      <div className="overview-grid">
        <section className="champion-card">
          <div className="hero-inner">
            <div className="hero-top">
              <span className="champion-tag">
                <Crown size={14} />
                Dev champion
              </span>
              {champion && (
                <span className="revision">Revision {String(p.revision).padStart(2, '0')}</span>
              )}
            </div>
            {champion && decision ? (
              <>
                <div className="hero-identity">
                  <button onClick={() => show({ type: 'model', id: champion.id })}>
                    {champion.name}
                    <ArrowUpRight size={21} />
                  </button>
                  <p className="champion-evidence">
                    {evidenceLabel(decisionKind(decision))} · {familyLabel(champion.family)}
                  </p>
                </div>
                <div className="hero-bottom">
                  <div>
                    <span className="hero-caption">Held-out {decision.policy.label}</span>
                    <div className="hero-score">
                      <span title={String(decision.score)}>{selectionScore(decision.score)}</span>
                      {decision.improvement !== null && (
                        <span className="score-delta">
                          <TrendingUp size={12} />
                          {decisionDelta(decision)}
                        </span>
                      )}
                    </div>
                    <button
                      className="hero-version"
                      onClick={() => show({ type: 'evaluationInfo', id: decision.evaluationId })}
                    >
                      {evName(db, decision.evaluationId)}
                      <span>·</span>
                      {fmtDate(decision.at)}
                    </button>
                  </div>
                  <Button icon={Copy} onClick={() => show({ type: 'handoff', id: champion.id })}>
                    Copy Champion Info
                  </Button>
                </div>
              </>
            ) : (
              <div className="hero-empty">
                <h2>No champion yet{db.mode === 'live' ? ' in Dev' : ''}</h2>
                <p>The first model that passes evaluation becomes the champion. Later training runs can challenge it.</p>
                {split && (
                  <div className="setup-split">
                    <div>
                      <strong>Selected split</strong>{' '}
                      <TextLink onClick={() => show({ type: 'assignment', id: split.id })}>
                        {split.name} · v{split.version}
                      </TextLink>
                    </div>
                    <dl>
                      {split.stats.map((part) => (
                        <div key={part.name}>
                          <dt>{part.name} rows</dt>
                          <dd>{part.rows.toLocaleString()}</dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                )}
                {db.mode === 'live' && evaluation && (
                  <TextLink onClick={() => show({ type: 'submit' })}>Import pipeline report</TextLink>
                )}
              </div>
            )}
          </div>
        </section>
        <section className="card policy-card">
          <div className="card-heading">
            <h2>
              <SlidersHorizontal size={17} />
              Champion selection rule
            </h2>
            <button className="version-chip" onClick={() => go('settings')}>
              v{pol.version}
            </button>
          </div>
          <dl className="policy-rows">
            <div>
              <dt>Selection metric</dt>
              <dd>{pol.label}</dd>
            </div>
            <div>
              <dt>Direction</dt>
              <dd>
                <Dir size={14} />
                {pol.direction === 'maximize' ? 'Maximize' : 'Minimize'}
              </dd>
            </div>
            <div>
              <dt>Min. improvement</dt>
              <dd>
                {scoreText(
                  pol.threshold,
                  pol.mode === 'percentage' ? 1 : pol.metric === 'rmse' ? 1 : 3,
                )}{' '}
                {pol.mode === 'percentage' ? '%' : 'absolute'}
              </dd>
            </div>
            <div>
              <dt>Evaluation version</dt>
              <dd>
                {pol.evaluationId ? (
                  <button
                    className="eval-chip"
                    onClick={() => show({ type: 'evaluationInfo', id: pol.evaluationId })}
                  >
                    <Layers3 size={12} />
                    {evName(db, pol.evaluationId)}
                  </button>
                ) : (
                  <TextLink onClick={() => go('data')}>Choose a holdout</TextLink>
                )}
              </dd>
            </div>
          </dl>
          <button className="policy-footer" onClick={() => go('settings')}>
            View selection rule
            <ChevronRight size={14} />
          </button>
        </section>
        {history.length > 0 && (
          <section className="card performance-card">
            <div className="card-heading">
              <div>
                <h2>
                  <ChartNoAxesCombined size={18} />
                  Champion performance
                </h2>
                <p>
                  Held-out {pol.label} · {evName(db, pol.evaluationId)}
                </p>
              </div>
              <select
                aria-label="Performance history range"
                className="small-select"
                value={range}
                onChange={(e) => setRange(e.target.value)}
              >
                <option value="6">Last 6 decisions</option>
                <option value="3">Last 3 decisions</option>
                <option value="all">All decisions</option>
              </select>
            </div>
            {comparableTrend.length > 1 ? (
              <Suspense fallback={<p>Loading performance chart…</p>}>
                <PerformanceChart decisions={comparableTrend} />
              </Suspense>
            ) : summaryDecision ? (
              <div className="card-heading">
                <div>
                  <h3>
                    {comparableTrend.length ? 'First comparable selection' : 'Latest recorded decision'}
                  </h3>
                  <p>
                    Held-out {summaryDecision.policy.label}{' '}
                    <strong title={String(summaryDecision.score)}>
                      {selectionScore(summaryDecision.score)}
                    </strong>
                  </p>
                  <DecisionPopulation decision={summaryDecision} />
                  {!comparableTrend.length && (
                    <p>
                      A trend requires decisions with verified holdout membership and scoring details.
                    </p>
                  )}
                </div>
              </div>
            ) : (
              <Empty
                title="No comparable decisions yet"
                message="Measured decisions on a common holdout appear here."
              />
            )}
            <div className="chart-footer">
              {comparableTrend.length > 1 && (
                <div className="legend">
                  <span>
                    <i />
                    Champion
                  </span>
                  <span>
                    <i className="legend-dot" />
                    Challenger
                  </span>
                </div>
              )}
              <button className="subtle-link" onClick={() => show({ type: 'history' })}>
                Decision history
                <ChevronRight size={13} />
              </button>
            </div>
          </section>
        )}
        {champion ? <ReleasePath /> : (candidates.length > 0 || history.length > 0) && (
          <section className="card activity-card">
            <div className="card-heading">
              <h2>
                <Activity size={17} />
                Model activity
              </h2>
              <TextLink onClick={() => show({ type: 'activity' })}>View all</TextLink>
            </div>
            <ActivityFeed />
          </section>
        )}
      </div>
      <ChampionInputs db={db} project={p} />
      {candidates.length > 0 && (
        <section className="card table-card">
          <div className="card-heading">
            <h2>
              <GitCompareArrows size={18} />
              Recent challengers<span className="count-chip">{candidates.length > 4 ? '4 of ' + candidates.length : candidates.length}</span>
            </h2>
            <TextLink onClick={() => go('models')}>View model history</TextLink>
          </div>
          <ChallengerTable rows={candidates.slice(0, 4).map((model) => ({ model }))} />
        </section>
      )}
      {history.length > 1 && (
        <section className="card table-card">
          <div className="card-heading">
            <h2>
              <GitCompareArrows size={18} />
              Decision history
            </h2>
            <TextLink onClick={() => show({ type: 'history' })}>View all decisions</TextLink>
          </div>
          <HistoryList list={history.slice(0, 2)} />
        </section>
      )}
    </>
  )
}
export function Projects() {
  const { db, go, show } = useWorkspace()
  return (
    <>
      <PageTitle
        title="All Projects"
        subtitle="Prediction targets, current champions, and work in progress."
      >
        <Button variant="primary" icon={Plus} onClick={() => show({ type: 'project' })}>
          Create Project
        </Button>
      </PageTitle>
      <div className="project-grid">
        {[...new Set(db.projects.map((p) => p.family).filter((name): name is string => !!name))].map(
          (family) => {
            const members = db.projects.filter((project) => project.family === family)
            const outcomes = new Set(members.map((project) => project.outcome)).size
            const champions = members.filter((project) => project.championId).length
            const pending = members.reduce(
              (n, project) => n + pendingChallengers(db, project.id).length,
              0,
            )
            return (
              <section key={family} className="card project-card">
                <IconTile icon={Folder} />
                <h2>
                  <a className="text-link" href={familyPath(family)}>
                    {family}
                  </a>
                </h2>
                <p>
                  {outcomes} {outcomes === 1 ? 'outcome' : 'outcomes'} · {members.length}{' '}
                  {members.length === 1 ? 'model project' : 'model projects'}
                </p>
                <p>
                  {champions} {champions === 1 ? 'current champion' : 'current champions'} · {pending}{' '}
                  {pending === 1 ? 'pending challenger' : 'pending challengers'}
                </p>
              </section>
            )
          },
        )}
        {db.projects
          .filter((project) => !project.family)
          .map((p) => {
            const pol = activePolicy(db, p)
            const candidates = releaseModels(db, p.id)
            const last = candidates
              .filter((m) => !m.archived)
              .sort((a, b) => b.createdAt - a.createdAt)[0]
            const pending = pendingChallengers(db, p.id).length
            return (
              <section key={p.id} className="card project-card">
                <IconTile
                  icon={p.kind === 'Time series forecasting' ? ChartNoAxesCombined : Activity}
                />
                <h2>
                  <TextLink onClick={() => go('overview', p.id)}>
                    {p.name}
                  </TextLink>
                </h2>
                <p>
                  {p.kind} · {p.horizon}-day horizon
                </p>
                <dl className="key-values">
                  <div>
                    <dt>Target</dt>
                    <dd>
                      <code>{p.target}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Project Champion</dt>
                    <dd>{modelName(db, p.championId)}</dd>
                  </div>
                  <div>
                    <dt>Selection rule</dt>
                    <dd>
                      {pol.direction} {pol.label}
                    </dd>
                  </div>
                  <div>
                    <dt>Latest challenger</dt>
                    <dd>{last?.name ?? 'None yet'}</dd>
                  </div>
                  <div>
                    <dt>Pending comparisons</dt>
                    <dd>{pending}</dd>
                  </div>
                  <div>
                    <dt>Running evaluations</dt>
                    <dd>
                      {db.jobs.filter((j) => j.projectId === p.id && j.state === 'running').length}
                    </dd>
                  </div>
                </dl>
                <Button onClick={() => go('overview', p.id)}>Open project</Button>
              </section>
            )
          })}
      </div>
    </>
  )
}
