import { FamilyLink, FamilyNavigation } from './components/FamilyNavigation'
import { CopyRecordLink, RecordLink } from './components/RecordLink'
import { familyPath, predictionQuestion, projectCrumb } from './domain/families'
import { Fragment, lazy, Suspense, useCallback, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react'
import {
  Bell,
  ChartNoAxesCombined,
  Check,
  CheckCheck,
  ChevronRight,
  ChevronsUpDown,
  CirclePlay,
  FlaskConical,
  Network,
  Database,
  Files,
  Boxes,
  Workflow,
  FolderKanban,
  HeartPulse,
  Layers3,
  LayoutDashboard,
  PanelLeft,
  Plus,
  Settings2,
  X,
  type LucideIcon,
} from 'lucide-react'
import { byId, type Database as WorkspaceDB, type Project, type Environment } from './domain/types'
import { dismissMigrationStripped, migrationStripped, startClock, useDatabase, workspaceMode, workspaceUrl } from './domain/store'
import {
  navigationSection,
  pageNames,
  WorkspaceContext,
  type DataTab,
  type Page,
  type Panel,
} from './components/workspace'
import {
  hasRecord,
  isRecordPanel,
  readRecord,
  recordPath,
  recordRoutes,
  type RecordPanel,
} from './components/recordLinks'
import { FamilyPage } from './views/FamilyPage'
import { useDeliverySnapshots } from './components/useDeliverySnapshots'
import { VertexConnectionPanel, useVertexFeed } from './components/VertexConnection'
import { ModelNavigation } from './components/ModelNavigation'
import {
  dsName,
  evName,
  latestDecisions,
  Overlay,
  PageTitle,
  spaceName,
  splitName,
} from './components/ui'

// Keep the landing page and navigation available while individual screens load.
// Once a screen's code has been preloaded, it renders directly; React would otherwise show the
// loading message for at least 300 ms on its first visit, even with the code already fetched.
const preloaders: (() => Promise<unknown>)[] = []
function lazyView<Module, Props extends object>(
  load: () => Promise<Module>,
  select: (module: Module) => ComponentType<Props>,
) {
  let loaded: ComponentType<Props> | undefined
  const resolve = () => load().then((module) => (loaded ??= select(module)))
  preloaders.push(resolve)
  const Lazy = lazy(() => resolve().then((component) => ({ default: component })))
  return function LazyView(props: Props) {
    // Chosen once per mount, so a screen never swaps component type and loses its state.
    const [Loaded] = useState(() => loaded)
    return Loaded ? <Loaded {...props} /> : <Lazy {...props} />
  }
}

const loadOverview = () => import('./views/Overview')
const ActivityFeed = lazyView(loadOverview, (module) => module.ActivityFeed)
const HistoryList = lazyView(loadOverview, (module) => module.HistoryList)
const Overview = lazyView(loadOverview, (module) => module.Overview)
const Projects = lazyView(loadOverview, (module) => module.Projects)

const loadVerification = () => import('./views/Verification')
const Verification = lazyView(loadVerification, (module) => module.Verification)

const loadExperiments = () => import('./views/Experiments')
const ExperimentDetail = lazyView(loadExperiments, (module) => module.ExperimentDetail)
const ExperimentPage = lazyView(loadExperiments, (module) => module.ExperimentPage)
const ImportResults = lazyView(loadExperiments, (module) => module.ImportResults)

const loadModels = () => import('./views/Models')
const CompareModels = lazyView(loadModels, (module) => module.CompareModels)
const DecisionDetail = lazyView(loadModels, (module) => module.DecisionDetail)
const Handoff = lazyView(loadModels, (module) => module.Handoff)
const ModelDetail = lazyView(loadModels, (module) => module.ModelDetail)
const ModelsPage = lazyView(loadModels, (module) => module.ModelsPage)
const PipelineLibrary = lazyView(() => import('./views/PipelineLibrary'), (module) => module.PipelineLibrary)
const TrialDetail = lazyView(loadModels, (module) => module.TrialDetail)

const loadData = () => import('./views/Data')
const AssignmentDetail = lazyView(loadData, (module) => module.AssignmentDetail)
const DataPage = lazyView(loadData, (module) => module.DataPage)
const DatasetDetail = lazyView(loadData, (module) => module.DatasetDetail)
const EvaluationDetail = lazyView(loadData, (module) => module.EvaluationDetail)
const EvaluationEditor = lazyView(loadData, (module) => module.EvaluationEditor)
const RegisterDataset = lazyView(loadData, (module) => module.RegisterDataset)
const SplitEditor = lazyView(loadData, (module) => module.SplitEditor)

const loadSpaces = () => import('./views/Spaces')
const SpaceDetail = lazyView(loadSpaces, (module) => module.SpaceDetail)
const SpacesPage = lazyView(loadSpaces, (module) => module.SpacesPage)

const loadSettings = () => import('./views/Settings')
const EditProjectNames = lazyView(loadSettings, (module) => module.EditProjectNames)
const ProjectEditor = lazyView(loadSettings, (module) => module.ProjectEditor)
const Scenarios = lazyView(loadSettings, (module) => module.Scenarios)
const Settings = lazyView(loadSettings, (module) => module.Settings)

const loadChallengers = () => import('./views/Challengers')
const Challengers = lazyView(loadChallengers, (module) => module.Challengers)
const ReleaseReview = lazyView(loadChallengers, (module) => module.ReleaseReview)
const SubmitChallenger = lazyView(loadChallengers, (module) => module.SubmitChallenger)
const ImportPipelineReport = lazyView(loadChallengers, (module) => module.ImportPipelineReport)

const loadEnvironments = () => import('./views/Environments')
const Environments = lazyView(loadEnvironments, (module) => module.Environments)
const SourceCatalogView = lazyView(() => import('./views/SourceData'), (module) => module.SourceCatalogView)
const EnvironmentHandoffDetail = lazyView(loadEnvironments, (module) => module.EnvironmentHandoffDetail)

// Fetch every screen in the background once the first one has rendered, so later
// navigation shows the page at once instead of a loading message.
const preloadScreens = () => preloaders.forEach((preload) => void preload().catch(() => {}))

const navigation: [Page, LucideIcon][] = [
  ['overview', LayoutDashboard],
  ['models', Boxes],
  ['environments', Workflow],
  ['data', Database],
]
interface Route {
  page: Page
  projectId: string
  record?: RecordPanel
  dataTab?: DataTab
  verificationRun?: string
  search?: string
  recipe?: string
  family?: string
  stage?: Environment
}

const dataPaths: Record<DataTab, string> = {
  Datasets: 'data',
  'Saved splits': 'data/splits',
  'Evaluation versions': 'data/evaluations',
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function basePath(route: Route): string {
  if (route.page === 'family') return familyPath(route.family!) + (route.stage && route.stage !== 'dev' ? '/' + route.stage : '')
  if (route.page === 'projects') return '#/projects'
  const project = '#/' + encodeURIComponent(route.projectId) + '/'
  switch (route.page) {
    case 'data': return project + dataPaths[route.dataTab ?? 'Datasets'] + (route.search ?? '')
    case 'pipelines':
    case 'experiments': return project + route.page + (route.search ?? '')
    case 'training': return project + 'pipelines/train' + (route.recipe ? '/' + encodeURIComponent(route.recipe) : '') + (route.search ?? '')
    case 'versions': return project + 'models/versions'
    case 'environments': return project + 'promotion'
    case 'source': return project + 'source-data' + (route.search ?? '')
    case 'verification': return project + 'verification' + (route.verificationRun ? '/' + encodeURIComponent(route.verificationRun) : '')
    default: return project + route.page
  }
}

function readRoute(db: WorkspaceDB): Route {
  const hash = location.hash.slice(1)
  const queryIndex = hash.indexOf('?')
  const pathname = queryIndex < 0 ? hash : hash.slice(0, queryIndex)
  const [encodedId, ...parts] = pathname
    .replace(/^\/|\/$/g, '')
    .split('/')
  const id = decodeSegment(encodedId)
  if (id === 'families') {
    let family = ''
    try {
      family = decodeURIComponent(parts[0] ?? '')
    } catch {
      // A malformed family link uses the same recovery view as an unknown family.
    }
    return { page: 'family', family, projectId: '', stage: parts[1] === 'qa' || parts[1] === 'prod' ? parts[1] : 'dev' }
  }
  const lastId = localStorage.getItem('ml.selected-project.' + workspaceMode)
  const last = db.projects.find((project) => project.id === lastId) ?? db.projects[0]
  if (!id && last.family) return { page: 'family', family: last.family, projectId: '' }
  const projectId = id && id !== 'projects' ? id : last.id
  const path = parts.join('/')
  const record = id && id !== 'projects' ? readRecord(path) : undefined
  const saved = history.state
  const top = Array.isArray(saved?.panels) ? saved.panels.at(-1) : undefined
  const prefix = '#/' + encodeURIComponent(projectId) + '/'
  const section =
    record &&
    top?.type === record.type &&
    top.id === record.id &&
    saved.model === projectId &&
    typeof saved.base === 'string' &&
    saved.base.startsWith(prefix)
      ? saved.base.slice(prefix.length)
      : path + (queryIndex < 0 ? '' : hash.slice(queryIndex))
  const searchIndex = section.indexOf('?')
  const search = searchIndex < 0 ? undefined : section.slice(searchIndex)
  const [root, tab, version] = (searchIndex < 0 ? section : section.slice(0, searchIndex)).split('/')
  let page = root
  if (root === 'pipelines' && tab === 'train') page = 'training'
  if (root === 'models' && tab === 'versions') page = 'versions'
  if (root === 'promotion') page = 'environments'
  if (root === 'source-data') page = 'source'
  return {
    page:
      id === 'projects'
        ? 'projects'
        : page && page !== 'family' && Object.hasOwn(pageNames, page)
          ? (page as Page)
          : 'overview',
    projectId,
    record,
    search,
    recipe: page === 'training' && version ? decodeSegment(version) : undefined,
    verificationRun: page === 'verification' && tab ? decodeSegment(tab) : undefined,
    dataTab:
      page === 'data'
        ? tab === 'splits'
          ? 'Saved splits'
          : tab === 'evaluations'
            ? 'Evaluation versions'
            : 'Datasets'
        : undefined,
  }
}

function routeProject(db: WorkspaceDB, route: Route) {
  if (route.page === 'family') {
    // Stay on the model project the person was working in, so the sidebar does not change under them.
    const lastId = localStorage.getItem('ml.selected-project.' + workspaceMode)
    const members = db.projects.filter((project) => project.family === route.family)
    return members.find((project) => project.id === lastId) ?? members[0]
  }
  if (route.page === 'projects') return db.projects[0]
  return db.projects.find((project) => project.id === route.projectId)
}
function restoreStack(db: WorkspaceDB, p: Project, route: ReturnType<typeof readRoute>): Panel[] {
  if (route.page === 'family' || route.page === 'projects') {
    const editor = history.state?.panels?.at(-1)
    return history.state?.model === p.id && editor?.type === 'project' ? [editor] : []
  }
  const panels: Panel[] =
    history.state?.model === p.id && Array.isArray(history.state.panels) ? history.state.panels : []
  const belongs = (items: { id: string; projectId: string }[], id: string) =>
    items.some((r) => r.id === id && r.projectId === p.id)
  const restored = panels.filter((panel) => {
    switch (panel.type) {
      case 'release':
        return hasRecord(db, p.id, panel)
      case 'model':
      case 'handoff':
        return belongs(db.models, panel.id)
      case 'decision':
        return belongs(db.decisions, panel.id)
      case 'environmentHandoff':
        return belongs(db.environmentHandoffs ?? [], panel.id)
      case 'dataset':
        return belongs(db.datasets, panel.id)
      case 'assignment':
        return belongs(db.assignments, panel.id)
      case 'evaluationInfo':
        return belongs(db.evaluations, panel.id)
      case 'space':
        return belongs(db.spaces, panel.id)
      case 'experiment':
        return belongs(db.experiments, panel.id)
      case 'trial':
        return belongs(db.experiments, db.trials.find((t) => t.id === panel.id)?.experimentId ?? '')
      case 'compare':
        return (
          panel.ids.every((id) => belongs(db.models, id)) &&
          (!panel.decisionId || belongs(db.decisions, panel.decisionId))
        )
      case 'submit':
        return !panel.modelId || belongs(db.models, panel.modelId)
      case 'register':
        return (!panel.parentId || belongs(db.datasets, panel.parentId)) &&
          (!panel.splitDatasetId || belongs(db.datasets, panel.splitDatasetId))
      case 'split':
        return !panel.datasetId || belongs(db.datasets, panel.datasetId)
      case 'evaluation':
        return !panel.assignmentId || belongs(db.assignments, panel.assignmentId)
      default:
        return [
          'project',
          'editProjectNames',
          'history',
          'activity',
          'scenarios',
          'import',
        ].includes(panel.type)
    }
  })
  const top = restored.at(-1)
  if (
    route.record &&
    (!isRecordPanel(top) || top.type !== route.record.type || top.id !== route.record.id)
  )
    return [route.record]
  return restored
}
function focusContent() {
  requestAnimationFrame(() => document.getElementById('main-content')?.focus())
}
export default function App() {
  const db = useDatabase(),
    [route, setRoute] = useState(() => readRoute(db))
  useEffect(() => {
    const idle = window.requestIdleCallback ?? ((run: () => void) => window.setTimeout(run, 1500))
    const cancel = window.cancelIdleCallback ?? window.clearTimeout
    const handle = idle(preloadScreens)
    return () => cancel(handle)
  }, [])
  useEffect(() => {
    const update = () => setRoute(readRoute(db))
    if (!location.hash) {
      const landing = readRoute(db)
      if (landing.family) history.replaceState(null, '', familyPath(landing.family))
    }
    window.addEventListener('hashchange', update)
    window.addEventListener('popstate', update)
    return () => {
      window.removeEventListener('hashchange', update)
      window.removeEventListener('popstate', update)
    }
  }, [db])
  const p = routeProject(db, route)
  const lastFamily = useRef<{ name: string; memberId: string } | undefined>(undefined)
  useEffect(() => {
    if (route.page !== 'family') {
      lastFamily.current = undefined
      return
    }
    if (p?.family) {
      lastFamily.current = { name: p.family, memberId: p.id }
      return
    }
    // Another tab can move the last project out of the family currently on screen.
    const previous = lastFamily.current
    if (!previous || previous.name !== route.family) return
    const moved = db.projects.find((project) => project.id === previous.memberId)
    if (!moved) return
    const next: Route = moved.family
      ? { page: 'family', family: moved.family, projectId: '' }
      : { page: 'overview', projectId: moved.id }
    history.replaceState(null, '', basePath(next))
    setRoute(next)
  }, [db.projects, p, route])
  const recordRoute = route.record && recordRoutes[route.record.type]
  if (!p || (route.record && !hasRecord(db, p.id, route.record)))
    return (
      <main id="main-content" className="startup-error">
        <h1>
          {route.page === 'family'
            ? 'Model family unavailable'
            : p
              ? recordRoute?.name + ' unavailable'
              : 'Model project unavailable'}
        </h1>
        <p>This link could not be resolved in the {workspaceMode} workspace.</p>
        {p && recordRoute && (
          <a className="btn secondary" href={'#/' + encodeURIComponent(p.id) + '/' + recordRoute.path}>
            {recordRoute.list}
          </a>
        )}{' '}
        <a className="btn primary" href="#/projects">
          All Projects
        </a>
      </main>
    )
  return <WorkspaceApp db={db} p={p} route={route} setRoute={setRoute} />
}
function WorkspaceApp({
  db,
  p,
  route,
  setRoute,
}: {
  db: WorkspaceDB
  p: Project
  route: ReturnType<typeof readRoute>
  setRoute: (v: ReturnType<typeof readRoute>) => void
}) {
  const page = route.page
  const section = navigationSection(page)
  const modelPage = page !== 'projects' && page !== 'family'
  // The sidebar stays anchored to the selected model project on every page but All Projects.
  const anchored = page !== 'projects'
  const selectorLabel = anchored ? 'Model project' : 'Workspace'
  const selectorName = anchored ? p.name : 'All Projects'
  const ready = Boolean(byId(db.policies, p.policyId).evaluationId)
  const syncWorkspace = modelPage && page !== 'verification' && page !== 'pipelines' && page !== 'source'
  const followsTraining = page === 'overview' || page === 'training' || page === 'challengers' || page === 'models'
  const vertex = useVertexFeed(p, ready && workspaceMode === 'live' && followsTraining)
  const deliveryError = useDeliverySnapshots(db, p, syncWorkspace)
  const resourceKey = 'ml.resource-environment.' + workspaceMode + '.' + p.id
  const [resourceChoices, setResourceChoices] = useState<Record<string, Environment>>({})
  const storedStage = localStorage.getItem(resourceKey)
  const resourceStage =
    resourceChoices[p.id] ?? (storedStage === 'qa' || storedStage === 'prod' ? storedStage : 'dev')
  function chooseResources(stage: Environment) {
    localStorage.setItem(resourceKey, stage)
    setResourceChoices((current) => ({ ...current, [p.id]: stage }))
  }
  const [stack, setStack] = useState<Panel[]>(() => restoreStack(db, p, route)),
    [selector, setSelector] = useState(false),
    [mobile, setMobile] = useState(false),
    [compact, setCompact] = useState(() => window.matchMedia('(max-width: 760px)').matches),
    [collapsed, setCollapsed] = useState(false)
  const [stripped, setStripped] = useState(migrationStripped)
  const [toast, notify] = useState(''),
    selectorRef = useRef<HTMLDivElement>(null),
    selectorButton = useRef<HTMLButtonElement>(null),
    navigationToggle = useRef<HTMLButtonElement>(null)
  const dismissNavigation = useCallback(() => {
    setMobile(false)
    setSelector(false)
    navigationToggle.current?.focus()
  }, [])
  useEffect(() => {
    const media = window.matchMedia('(max-width: 760px)')
    const resize = () => {
      setCompact(media.matches)
      setMobile(false)
      setSelector(false)
    }
    media.addEventListener('change', resize)
    return () => media.removeEventListener('change', resize)
  }, [])
  useEffect(() => {
    if (mobile) selectorButton.current?.focus()
  }, [mobile])
  useEffect(() => {
    if (!mobile || selector) return
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismissNavigation()
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [mobile, selector, dismissNavigation])
  const writeStack = (items: Panel[], replacing = false, background = route) => {
    const top = items.at(-1)
    const record = isRecordPanel(top) ? top : undefined
    const base = basePath(background)
    const url = record ? recordPath(p.id, record) : base
    history[replacing ? 'replaceState' : 'pushState']({ model: p.id, panels: items, base }, '', url)
    setRoute({ ...background, record })
    setStack(items)
    setSelector(false)
    setMobile(false)
  }
  const show = (panel: Panel) => writeStack([...stack, panel])
  const close = () => {
    if (stack.length > 1) history.back()
    else writeStack([], true)
  }
  const replace = (panel: Panel) => writeStack([...stack.slice(0, -1), panel], true)
  useEffect(() => {
    // Older tabs kept open record drawers only in the browser's history state.
    const top = stack.at(-1)
    if (route.record || !isRecordPanel(top)) return
    const base = basePath(route)
    history.replaceState({ model: p.id, panels: stack, base }, '', recordPath(p.id, top))
    setRoute({ ...route, record: top })
  }, [p.id, route, setRoute, stack])
  const go = useCallback(
    (next: Page, id?: string, panel?: Panel) => {
      const projectId = id || p.id
      const record = isRecordPanel(panel) ? panel : undefined
      const page = record ? recordRoutes[record.type].page : next
      const family =
        page === 'family' ? db.projects.find((project) => project.id === projectId)?.family : undefined
      if (page === 'family' && !family) return
      const destination: Route = {
        page,
        projectId,
        family,
        record,
        dataTab: record?.type === 'assignment' ? 'Saved splits' : undefined,
      }
      const base = basePath(destination)
      const url = record ? recordPath(projectId, record) : base
      const panels = panel ? [panel] : []
      history.pushState(panel ? { model: projectId, panels, base } : null, '', url)
      setRoute(destination)
      if (page !== 'projects') localStorage.setItem('ml.selected-project.' + workspaceMode, projectId)
      setStack(panels)
      setSelector(false)
      setMobile(false)
      window.scrollTo(0, 0)
      if (!panel) focusContent()
    },
    [p.id, db.projects],
  )
  useEffect(() => {
    const listener = () => {
      const next = readRoute(db)
      setRoute(next)
      const dest = routeProject(db, next)
      const restored = dest ? restoreStack(db, dest, next) : []
      setStack(restored)
      if (dest && next.page !== 'projects')
        localStorage.setItem('ml.selected-project.' + workspaceMode, dest.id)
      if (!restored.length) focusContent()
      setSelector(false)
      setMobile(false)
    }
    window.addEventListener('popstate', listener)
    window.addEventListener('hashchange', listener)
    return () => {
      window.removeEventListener('popstate', listener)
      window.removeEventListener('hashchange', listener)
    }
  }, [db])
  useEffect(() => startClock(notify), [])
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => notify(''), 4300)
    return () => clearTimeout(timer)
  }, [toast])
  useEffect(() => {
    document.title =
      (page === 'family'
        ? p.family
        : page === 'projects'
          ? 'All Projects'
          : pageNames[page] + ' · ' + p.name) + ' | Model Lifecycle'
  }, [p, page])
  useEffect(() => {
    if (!selector) return
    const outside = (e: MouseEvent) => {
      if (!selectorRef.current?.contains(e.target as Node)) setSelector(false)
    }
    const keys = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelector(false)
        selectorButton.current?.focus()
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const buttons = Array.from(
            selectorRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') || [],
          ),
          cur = buttons.indexOf(document.activeElement as HTMLButtonElement)
        buttons[(cur + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
        e.preventDefault()
      }
    }
    document.addEventListener('mousedown', outside)
    document.addEventListener('keydown', keys)
    return () => {
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('keydown', keys)
    }
  }, [selector])
  const panel = stack.at(-1),
    isForm =
      panel &&
      [
        'submit',
        'import',
        'project',
        'editProjectNames',
        'register',
        'split',
        'scenarios',
        'evaluation',
      ].includes(panel.type)
  let body: ReactNode,
    title = '',
    category = ''
  if (panel?.type === 'submit' && db.mode === 'live' && !panel.modelId) {
    title = 'Import pipeline report'
    category = predictionQuestion(p)
    body = <ImportPipelineReport />
  } else if (panel && !ready && ['submit', 'import', 'evaluationInfo'].includes(panel.type)) {
    title = 'Set up held-out evaluation'
    body = (
      <p>
        Register a dataset, then select a saved split for evaluation.{' '}
        <button className="text-link" onClick={() => go('data')}>
          Open project data
        </button>
      </p>
    )
  } else if (
    panel &&
    panel.type === 'split' &&
    !db.datasets.some((d) => d.projectId === p.id)
  ) {
    title = 'Saved splits'
    body = (
      <p>Register a dataset first. Published GCS snapshots include their saved split assignments.</p>
    )
  } else if (
    panel &&
    panel.type === 'evaluation' &&
    !db.assignments.some((a) => a.projectId === p.id)
  ) {
    title = 'Create evaluation version'
    body = <p>Register a dataset and save a split before creating an evaluation version.</p>
  } else if (panel)
    switch (panel.type) {
      case 'submit':
        title = panel.modelId ? 'Add training lineage' : 'Submit Challenger'
        category = predictionQuestion(p)
        body = <SubmitChallenger example={panel.example} modelId={panel.modelId} />
        break
      case 'environmentHandoff':
        title = 'Environment handoff'
        category = predictionQuestion(p)
        body = <EnvironmentHandoffDetail id={panel.id} />
        break
      case 'release':
        title = byId(db.models, panel.id).name
        category = 'Candidate review · ' + predictionQuestion(p)
        body = <ReleaseReview id={panel.id} />
        break
      case 'import':
        title = 'Update historical report'
        category = 'Externally reported experiment'
        body = <ImportResults runKey={panel.key} />
        break
      case 'experiment':
        title = byId(db.experiments, panel.id).name
        category = 'Experiment'
        body = <ExperimentDetail id={panel.id} />
        break
      case 'trial':
        title = 'Trial ' + byId(db.trials, panel.id).number
        category = 'Trial details'
        body = <TrialDetail id={panel.id} />
        break
      case 'model':
        title = byId(db.models, panel.id).name
        category = 'Model version'
        body = <ModelDetail id={panel.id} />
        break
      case 'decision':
        title = 'Decision evidence'
        category = predictionQuestion(p)
        body = <DecisionDetail id={panel.id} />
        break
      case 'handoff':
        title = p.championId === panel.id ? 'Copy Champion Info' : 'Historical Model Info'
        category = 'Configuration handoff'
        body = <Handoff id={panel.id} />
        break
      case 'compare':
        title = 'Compare models'
        category = predictionQuestion(p)
        body = <CompareModels ids={panel.ids} decisionId={panel.decisionId} />
        break
      case 'history':
        title = 'Champion history'
        category = predictionQuestion(p)
        body = <HistoryList list={latestDecisions(db, p)} />
        break
      case 'activity':
        title = 'Project activity'
        category = predictionQuestion(p)
        body = <ActivityFeed full />
        break
      case 'register':
        title = panel.create ? 'Create dataset' : panel.splitDatasetId ? 'Import published split receipt' : panel.parentId ? 'Register new snapshot' : 'Register Dataset'
        category = db.mode === 'demo' ? 'Simulated GCS discovery' : 'Dataset registration'
        body = <RegisterDataset parentId={panel.parentId} splitDatasetId={panel.splitDatasetId} create={panel.create} />
        break
      case 'dataset':
        title = dsName(db, panel.id)
        category = 'Dataset snapshot'
        body = <DatasetDetail id={panel.id} />
        break
      case 'split':
        title = 'Define the split'
        category = predictionQuestion(p)
        body = <SplitEditor datasetId={panel.datasetId} assignmentId={panel.assignmentId} />
        break
      case 'assignment':
        title = splitName(db, panel.id)
        category = 'Split assignment · ' + predictionQuestion(p)
        body = <AssignmentDetail id={panel.id} />
        break
      case 'evaluation':
        title = 'Create Evaluation Version'
        category = predictionQuestion(p)
        body = <EvaluationEditor assignmentId={panel.assignmentId} />
        break
      case 'evaluationInfo':
        title = evName(db, panel.id)
        category = 'Evaluation version'
        body = <EvaluationDetail id={panel.id} />
        break
      case 'space':
        title = spaceName(db, panel.id)
        category = 'Search-space version'
        body = <SpaceDetail id={panel.id} />
        break
      case 'project':
        title = 'Create Project'
        category = 'Model workspace'
        body = <ProjectEditor family={panel.family} />
        break
      case 'editProjectNames':
        title = 'Edit project names'
        category = p.name
        body = <EditProjectNames />
        break
      case 'scenarios':
        title = 'Demo scenarios'
        category = 'Model Lifecycle'
        body = <Scenarios />
        break
    }
  const screen: Record<Page, ReactNode> = {
    overview: <Overview />,
    verification: (
      <Verification
        run={route.verificationRun}
        select={(verificationRun) => writeStack([], false, { ...route, verificationRun })}
      />
    ),
    family: <FamilyPage stage={route.stage ?? 'dev'} selectStage={(stage) => writeStack([], false, { ...route, stage })} />,
    pipelines: <PipelineLibrary />,
    source: (
      <div className="source-catalog in-app">
        <SourceCatalogView
          initialEnvironment={new URLSearchParams(route.search).get('environment')}
          focusMonitoring={new URLSearchParams(route.search).get('focus') === 'monitoring'}
          datasetsHref={'#/' + encodeURIComponent(p.id) + '/data'}
          snapshotAction={(source) => {
            if (source.environment !== 'dev' || source.shared) return undefined
            if (source.target !== p.target || source.horizon !== p.horizon) return undefined
            const existing = db.datasets.find(
              (d) => d.projectId === p.id && d.published && d.uri === source.root + '/model_data/',
            )
            return existing
              ? { label: 'Open in ' + projectCrumb(p), onClick: () => go('data', p.id, { type: 'dataset', id: existing.id }) }
              : { label: 'Register in ' + projectCrumb(p), onClick: () => go('data', p.id, { type: 'register' }) }
          }}
          // Keep the chosen environment in the address without reloading the page.
          onEnvironment={(environment) =>
            history.replaceState(history.state, '', basePath({ ...route, search: '?environment=' + environment }))
          }
        />
      </div>
    ),
    training: (
      <>
        <PageTitle title="Training & runs" subtitle="Review the data and pipeline before starting a run. Completed runs link to the model they produced.">
          <a className="btn secondary" href={'#/' + encodeURIComponent(p.id) + '/pipelines'}>
            Available pipelines
          </a>
        </PageTitle>
        {db.mode === 'live' ? (
          <VertexConnectionPanel state={vertex} recipe={route.recipe} />
        ) : (
          <section className="card demo-training">
            <FlaskConical size={24} />
            <h2>Rehearse a training result</h2>
            <p>Submit a simulated challenger to compare scores and try promotion locally.</p>
            <button className="btn primary" onClick={() => go('challengers', p.id, { type: 'submit' })}>
              Submit Challenger
            </button>
            <a href={workspaceUrl('live')}>Open live pipelines</a>
          </section>
        )}
      </>
    ),
    challengers: <Challengers />,
    environments: <Environments />,
    decisions: (
      <>
        <PageTitle
          title="Decision history"
          subtitle="See which model stayed champion after each comparison, when the decision was made, and which scores determined it."
        />
        <ModelNavigation />
        <section className="card table-card">
          <HistoryList list={latestDecisions(db, p)} />
        </section>
      </>
    ),
    experiments: <ExperimentPage />,
    models: <Challengers />,
    versions: <ModelsPage />,
    data: (
      <DataPage
        syncError={deliveryError}
        tab={route.dataTab ?? 'Datasets'}
        setTab={(dataTab) => writeStack([], false, { ...route, dataTab, search: undefined })}
      />
    ),
    spaces: <SpacesPage />,
    settings: <Settings key={p.policyId} />,
    projects: <Projects />,
  }
  return (
    <WorkspaceContext.Provider
      value={{ db, p, page, resourceStage, chooseResources, go, show, replace, close, notify }}
    >
      <div
        className={
          'app-shell ' + (!compact && collapsed ? 'collapsed ' : '') + (mobile ? 'mobile-open' : '')
        }
      >
        <a
          className="skip-link"
          href="#main-content"
          onClick={(e) => {
            e.preventDefault()
            setMobile(false)
            setSelector(false)
            focusContent()
          }}
        >
          Skip to content
        </a>
        <header className="topbar">
          <div className="brand">
            <img src="/mark.svg" alt="" />
            <strong>Model Lifecycle</strong>
          </div>
          <button
            className="icon-btn sidebar-toggle"
            ref={navigationToggle}
            aria-label="Toggle sidebar"
            aria-controls="workspace-navigation"
            aria-expanded={compact ? mobile : !collapsed}
            onClick={() => {
              if (compact) {
                if (mobile) dismissNavigation()
                else setMobile(true)
              } else setCollapsed(!collapsed)
            }}
          >
            {mobile ? <X size={19} /> : <PanelLeft size={19} />}
          </button>
          <div className="breadcrumb">
            <button onClick={() => go('projects')}>Workspace</button>
            <ChevronRight aria-hidden="true" />
            {modelPage && (
              <>
                {p.family && (
                  <>
                    <button onClick={() => go('family')}>{p.family}</button>
                    <ChevronRight aria-hidden="true" />
                  </>
                )}
                <button onClick={() => go('overview')}>{projectCrumb(p)}</button>
                <ChevronRight aria-hidden="true" />
              </>
            )}
            {section !== page && pageNames[section] !== pageNames[page] && (
              <>
                <button onClick={() => go(section)}>{pageNames[section]}</button>
                <ChevronRight aria-hidden="true" />
              </>
            )}
            <strong aria-current="page">{page === 'family' ? p.family : pageNames[page]}</strong>
          </div>
          <div className="top-actions">
            <a className="demo-indicator mode-switch" href={workspaceMode === 'demo' ? '/' : '/?workspace=demo'}
              title={workspaceMode === 'demo' ? 'Open live workspace' : 'Open demo workspace'}
              aria-label={workspaceMode === 'demo' ? 'Demo mode · Open live workspace' : 'Live workspace · Open demo workspace'}>
              <i />
              {workspaceMode === 'demo' ? 'Demo mode' : 'Live workspace'}
            </a>
            {modelPage && (
              <>
                <span className="top-separator" />
                <button
                  className="icon-btn"
                  aria-label="Open project activity"
                  onClick={() => show({ type: 'activity' })}
                >
                  <Bell size={17} />
                  {db.jobs.some((j) => j.projectId === p.id && j.state === 'running') && (
                    <i className="unread" />
                  )}
                </button>
              </>
            )}
          </div>
        </header>
        {mobile && <div className="mobile-scrim" aria-hidden="true" onClick={dismissNavigation} />}
        <aside id="workspace-navigation" className="sidebar" inert={compact && !mobile}>
          <div className="sidebar-content">
            <div className="selector-wrap" ref={selectorRef}>
              <div className="nav-caption">{selectorLabel}</div>
              <button
                className="project-select"
                ref={selectorButton}
                aria-expanded={selector}
                aria-haspopup="menu"
                aria-label={'Select ' + selectorLabel.toLowerCase() + ' · ' + selectorName}
                onClick={() => setSelector(!selector)}
              >
                <span className="project-symbol">
                  {p.kind === 'Time series forecasting' ? (
                    <ChartNoAxesCombined size={17} />
                  ) : (
                    <HeartPulse size={17} />
                  )}
                </span>
                <strong>
                  {selectorName}
                  {p.family && anchored && (
                    <small>
                      {p.outcome} · {p.horizon} days
                    </small>
                  )}
                </strong>
                <ChevronsUpDown size={14} />
              </button>
              {selector && (
                <div role="menu" aria-label="Workspaces" className="project-menu">
                  <button role="menuitem" onClick={() => go('projects')}>
                    <Layers3 size={15} />
                    All Projects
                  </button>
                  {db.projects
                    .filter(
                      (project, i, all) =>
                        !project.family ||
                        all.findIndex((other) => other.family === project.family) === i,
                    )
                    .map((proj) => (
                      <button
                        role="menuitem"
                        key={proj.id}
                        onClick={() => {
                          // Keep the current model when its family is chosen again; open the same page for another model.
                          const target = proj.family && proj.family === p.family ? p : proj
                          go(page === 'projects' ? 'overview' : page, target.id)
                        }}
                      >
                        <FolderKanban size={15} />
                        {proj.family ?? proj.name}
                        {(p.id === proj.id || (p.family && p.family === proj.family)) &&
                          page !== 'projects' && <Check size={14} />}
                      </button>
                    ))}
                  <button role="menuitem" onClick={() => show({ type: 'project' })}>
                    <Plus size={15} />
                    Create Project
                  </button>
                </div>
              )}
            </div>
            <nav aria-label="Main navigation">
              {!anchored && (
                <button
                  aria-label="All Projects"
                  title="All Projects"
                  aria-current={page === 'projects' ? 'page' : undefined}
                  className={'nav-item' + (page === 'projects' ? ' selected' : '')}
                  onClick={() => go('projects')}
                >
                  <Layers3 size={18} />
                  <span>All Projects</span>
                </button>
              )}
              {anchored && navigation.map(([key, Icon]) => (
                <button
                  key={key}
                  className={'nav-item' + (section === key ? ' selected' : '')}
                  aria-current={section === key ? 'page' : undefined}
                  aria-label={pageNames[key]}
                  title={pageNames[key]}
                  onClick={() => go(key)}
                >
                  <Icon size={18} strokeWidth={1.8} />
                  <span>{pageNames[key]}</span>
                </button>
              ))}
              <div className={anchored ? 'nav-settings' : undefined}>
                {anchored && p.family && (
                  <button
                    className={'nav-item' + (page === 'family' ? ' selected' : '')}
                    aria-label="Family overview"
                    title={'Family overview · ' + p.family}
                    aria-current={page === 'family' ? 'page' : undefined}
                    onClick={() => go('family')}
                  >
                    <FolderKanban size={18} />
                    <span>Family overview</span>
                  </button>
                )}
                {anchored && (
                  <button className={'nav-item' + (section === 'pipelines' ? ' selected' : '')}
                    aria-current={section === 'pipelines' ? 'page' : undefined}
                    aria-label="Pipelines" title="Pipelines" onClick={() => go('pipelines')}>
                    <Network size={18} /><span>Pipelines</span>
                  </button>
                )}
                {anchored ? (
                  <button className={'nav-item' + (page === 'source' ? ' selected' : '')}
                    aria-current={page === 'source' ? 'page' : undefined}
                    aria-label="Source Data" title="Source Data · shared by all projects" onClick={() => go('source')}>
                    <Files size={17} /><span>Source Data</span>
                  </button>
                ) : (
                  <a className="nav-item catalog-link"
                    href={workspaceMode === 'demo' ? '/source-data/?from=' + encodeURIComponent('/?workspace=demo#/projects') : '/source-data/'}
                    aria-label="Source Data" title="Source Data · shared by all projects">
                    <Files size={17} /><span>Source Data</span>
                  </a>
                )}
                {anchored && (
                  <button className={'nav-item' + (page === 'settings' ? ' selected' : '')}
                    aria-current={page === 'settings' ? 'page' : undefined}
                    aria-label="Project Settings" title="Project Settings" onClick={() => go('settings')}>
                    <Settings2 size={17} /><span>Project settings</span>
                  </button>
                )}
              </div>
            </nav>
          </div>
          {workspaceMode === 'demo' && (
            <nav className="sidebar-bottom" aria-label="Workspace tools">
              <button className="scenario-button" aria-label="Demo scenarios" title="Demo scenarios" onClick={() => show({ type: 'scenarios' })}>
                <CirclePlay size={17} /><span>Demo scenarios</span>
              </button>
            </nav>
          )}
        </aside>
        <div className="main-column" inert={mobile}>
          {stripped.length > 0 && (
            <div className="callout migration-notice" role="alert">
              <span>
                Imported browser history included results this server did not record. They were removed from{' '}
                {stripped.length === 1 ? 'handoff ' : stripped.length + ' handoffs: '}
                {stripped.map((id, i) => {
                  const handoff = db.environmentHandoffs?.find((h) => h.id === id)
                  return (
                    <Fragment key={id}>
                      {i > 0 && ', '}
                      {handoff ? (
                        <RecordLink record={{ type: 'environmentHandoff', id }} projectId={handoff.projectId}>{id}</RecordLink>
                      ) : (
                        <code>{id}</code>
                      )}
                    </Fragment>
                  )
                })}
                . Run them again in their environment to record new results.
              </span>
              <button className="btn secondary" onClick={() => { dismissMigrationStripped(); setStripped([]) }}>
                Dismiss
              </button>
            </div>
          )}
          <main key={p.id + '-' + page + (route.search ?? '')} id="main-content" tabIndex={-1}>
            {modelPage && page !== 'source' && <FamilyNavigation />}
            <Suspense fallback={<p role="status" className="muted">Loading {pageNames[page]}…</p>}>
              {screen[page]}
            </Suspense>
          </main>
        </div>
      </div>
      {panel && (
        <Overlay
          key={stack.length + '-' + panel.type + ('id' in panel ? panel.id : '')}
          title={title}
          parentLink={modelPage && p.family && !isForm && <FamilyLink family={p.family} />}
          eyebrow={category}
          headerAction={isRecordPanel(panel) && <CopyRecordLink record={panel} />}
          modal={isForm}
          wide={panel.type === 'experiment' || panel.type === 'compare' || panel.type === 'split'}
          onBack={stack.length > 1 ? close : undefined}
          onClose={() => writeStack([], true)}
        >
          <Suspense fallback={<p role="status" className="muted">Loading details…</p>}>
            {body}
          </Suspense>
        </Overlay>
      )}
      {toast && (
        <div role="status" className="toast">
          <CheckCheck size={17} />
          {toast}
          <button aria-label="Dismiss notification" onClick={() => notify('')}>
            <X size={14} />
          </button>
        </div>
      )}
    </WorkspaceContext.Provider>
  )
}
