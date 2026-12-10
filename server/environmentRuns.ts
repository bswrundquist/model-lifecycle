import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import type { Connect, Plugin } from 'vite'
import { activeBinding, matchesBinding } from '../src/domain/bindings'
import {
  datasetIds,
  devScore,
  environmentIncumbent,
  environmentRunProblem,
  judge,
  recordEnvironmentEvaluation,
  stagePins,
  stageRecipe,
  type EnvironmentEvaluation,
  type EnvironmentRun,
} from '../src/domain/environmentRuns'
import type { EnvironmentHandoff } from '../src/domain/environments'
import type { LaunchReceipt, TrainingRequest } from '../src/domain/pipelines'
import type { ChallengerReport } from '../src/domain/releases'
import { activePolicy, byId, type Database } from '../src/domain/types'
import type { HeldOutResult, VertexSource } from '../src/domain/vertex'
import { inspectLaunch, type VerifiedRun } from './managedRuns'
import { getLaunch, PipelineError } from './pipelines'
import { submitReserved } from './submission'
import { evaluationFailure } from './vertex'
import { cloudReader } from './vertexOutput'
import { atomic, database, localRequest, persistShared, readShared, trustReceipt } from './workspace'

const exec = promisify(execFile)
type Nomination = { report: ChallengerReport; source: VertexSource }
interface Inspection {
  state: string
  failure?: string
  error?: string
  seconds?: number
  validation?: { score: number; rows: number }
}

function trusted<T>(identity: string): T | undefined {
  const row = database().prepare('SELECT body FROM verified WHERE identity=?').get(identity)
  return typeof row?.body === 'string' ? (JSON.parse(row.body) as T) : undefined
}

function liveHandoff(db: Database, id: string): EnvironmentHandoff {
  const handoff = byId(db.environmentHandoffs ?? [], id)
  if (handoff.mode !== 'live') throw new PipelineError('Open a live handoff.', 400)
  if (!matchesBinding(handoff.resources, activeBinding(handoff.stage)))
    throw new PipelineError('The destination binding changed. Prepare a new handoff.', 409)
  return handoff
}

/** Submit the champion's Dev recipe in the handoff's environment, on its promoted data. */
export async function trainInEnvironment(id: string): Promise<EnvironmentRun> {
  const db = readShared().db
  const handoff = liveHandoff(db, id)
  const problem = environmentRunProblem(db, handoff)
  if (problem) throw new PipelineError(problem, 409)
  const previous = handoff.environmentRun
  if (previous && getLaunch(previous.launchId)?.state !== 'failed') return previous
  const p = byId(db.projects, handoff.projectId)
  const b = activeBinding(handoff.stage)
  const { recipe, parameters, note } = stageRecipe(handoff.champion, b)
  const pins = stagePins(handoff, b)
  const ids = datasetIds(pins)
  const launchId = 'ml-ui-' + randomUUID()
  const request: TrainingRequest = {
    project: p.id,
    binding: b.revision,
    input: pins.input.sha256,
    policy: activePolicy(db, p).id,
    revision: handoff.champion.champion_revision,
    dataset: ids.dataset,
    split: ids.split,
    id: launchId,
    version: recipe.id,
  }
  const receipt: LaunchReceipt = {
    request,
    kind: 'train',
    recipe,
    pins,
    target: p.target,
    horizon: p.horizon,
    cloudProject: b.project,
    region: b.region,
    runner: b.runner,
    root: b.root.replace('{model}', p.id),
    run: `projects/${b.number}/locations/${b.region}/pipelineJobs/${launchId}`,
    parameters,
    stage: handoff.stage,
    handoff: handoff.id,
  }
  database()
    .prepare("INSERT INTO pipeline_launches VALUES(?,?,'reserved','pending',NULL)")
    .run(launchId, JSON.stringify(receipt))
  const run = await submitReserved(receipt)
  const record: EnvironmentRun = {
    launchId,
    run,
    submittedAt: new Date().toISOString(),
    recipe,
    parameters,
    ...(note && { recipeNote: note }),
  }
  atomic(() => {
    const current = readShared().db
    const target = byId(current.environmentHandoffs ?? [], id)
    const again = environmentRunProblem(current, target)
    if (again) throw new PipelineError(again, 409)
    if (target.environmentRun && getLaunch(target.environmentRun.launchId)?.state !== 'failed')
      throw new PipelineError('Another browser already started this run. Refresh the handoff.', 409)
    target.environmentRun = record
    trustReceipt('environment-run:' + id + ':' + launchId, record)
    persistShared(current)
  })
  return record
}

const inFlight = new Map<string, Promise<Inspection>>()
/** Check the run against its launch receipt. A verified success is cached with its nominee. */
export function inspectEnvironmentRun(run: EnvironmentRun): Promise<Inspection> {
  const saved = trusted<Inspection>('environment-inspection:' + run.launchId)
  if (saved) return Promise.resolve(saved)
  let task = inFlight.get(run.launchId)
  if (!task) {
    task = (async () => {
      const record = getLaunch(run.launchId)
      if (!record) throw new PipelineError('This run has no launch receipt on this server.', 404)
      const result: VerifiedRun = await inspectLaunch(record.receipt, await cloudReader())
      const inspection: Inspection = {
        state: result.state,
        ...(result.failure && { failure: result.failure }),
        ...(result.error && { error: result.error }),
        ...(result.seconds && { seconds: result.seconds }),
        ...(result.validation && {
          validation: { score: result.validation.score, rows: result.validation.rows },
        }),
      }
      if (result.state === 'SUCCEEDED' && result.report && result.source && !result.error) {
        trustReceipt('nominee:' + run.run, { report: result.report, source: result.source })
        trustReceipt('environment-inspection:' + run.launchId, inspection)
      }
      return inspection
    })().finally(() => inFlight.delete(run.launchId))
    inFlight.set(run.launchId, task)
  }
  return task
}

async function measure(handoff: EnvironmentHandoff, nominee: Nomination): Promise<HeldOutResult> {
  const b = activeBinding(handoff.stage)
  const pins = stagePins(handoff, b)
  const { stdout } = await exec(
    'uv',
    [
      'run',
      'data/score_challenger.py',
      JSON.stringify(nominee.report),
      JSON.stringify(nominee.source),
      b.revision,
      JSON.stringify({ stage: handoff.stage, pins }),
    ],
    { timeout: 300000, maxBuffer: 8 * 1024 * 1024 },
  ).catch((error: unknown) => {
    throw evaluationFailure(error, b)
  })
  const result: HeldOutResult = JSON.parse(stdout)
  if (!result.proof) throw Error('The evaluator returned an incomplete receipt.')
  trustReceipt('measurement:' + result.proof.report.uri, result)
  return result
}

/** Score the environment's model on its held-out patients and apply the champion rule there. */
export async function evaluateInEnvironment(id: string): Promise<EnvironmentEvaluation> {
  const db = readShared().db
  const handoff = liveHandoff(db, id)
  const problem = environmentRunProblem(db, handoff)
  if (problem) throw new PipelineError(problem, 409)
  const run = handoff.environmentRun
  if (!run) throw new PipelineError('Train in this environment first.', 409)
  const inspection = await inspectEnvironmentRun(run)
  const nominee = trusted<Nomination>('nominee:' + run.run)
  if (inspection.state !== 'SUCCEEDED' || !nominee)
    throw new PipelineError('Wait for the training run to finish and pass its checks.', 409)
  const result = await measure(handoff, nominee)
  const previous = environmentIncumbent(db, handoff)
  let incumbent: EnvironmentEvaluation['incumbent']
  if (previous?.evaluation && previous.environmentRun) {
    const old = previous.evaluation.measurement
    let score = old.score,
      rows = old.rows
    if (old.splitId !== result.splitId || old.scoringId !== result.scoringId) {
      // Different held-out patients: re-score the environment's champion on the new ones.
      const champion = trusted<Nomination>('nominee:' + previous.environmentRun.run)
      if (!champion) throw Error('Could not re-score the current champion in this environment.')
      const again = await measure(handoff, champion)
      score = again.score
      rows = again.rows
    }
    incumbent = { handoffId: previous.id, modelVersion: old.modelVersion, score, rows }
  }
  const p = byId(db.projects, handoff.projectId)
  const policy = activePolicy(db, p)
  const verdict = judge(policy, handoff.stage, result.score, incumbent)
  const evaluation: EnvironmentEvaluation = {
    ...verdict,
    metric: policy.metric,
    measurement: result,
    ...(inspection.validation && { validation: inspection.validation }),
    dev: devScore(handoff.champion),
    ...(incumbent && { incumbent }),
    recorded_at: new Date().toISOString(),
  }
  atomic(() => {
    const current = readShared().db
    recordEnvironmentEvaluation(current, id, evaluation)
    trustReceipt('environment-evaluation:' + id, evaluation)
    persistShared(current)
  })
  return evaluation
}

export function environmentRunsPlugin(): Plugin {
  const routes: Record<string, 'GET' | 'POST'> = {
    '/api/environment/train': 'POST',
    '/api/environment/run': 'GET',
    '/api/environment/evaluate': 'POST',
  }
  const handler: Connect.NextHandleFunction = async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const method = routes[url.pathname]
    if (!method) return next()
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    if (req.method !== method || !localRequest(req)) {
      res.statusCode = 403
      res.end(JSON.stringify({ error: 'Open the workspace on localhost to run environment jobs.' }))
      return
    }
    try {
      const id = url.searchParams.get('handoff') ?? ''
      if (url.pathname === '/api/environment/train') {
        res.end(JSON.stringify(await trainInEnvironment(id)))
        return
      }
      if (url.pathname === '/api/environment/evaluate') {
        res.end(JSON.stringify(await evaluateInEnvironment(id)))
        return
      }
      const run = byId(readShared().db.environmentHandoffs ?? [], id).environmentRun
      if (!run) throw new PipelineError('No run yet.', 404)
      res.end(JSON.stringify(await inspectEnvironmentRun(run)))
    } catch (e) {
      res.statusCode = e instanceof PipelineError ? e.status : 502
      res.end(JSON.stringify({ error: e instanceof Error ? e.message : 'Environment run failed.' }))
    }
  }
  return {
    name: 'environment-runs',
    configureServer: (s) => {
      s.middlewares.use(handler)
    },
    configurePreviewServer: (s) => {
      s.middlewares.use(handler)
    },
  }
}

