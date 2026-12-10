import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  configurations,
  eligibleTrials,
  type Exploration,
  type ExplorationRequest,
  type LiveTrial,
} from '../src/domain/explorations'
import { recipeIdentity, reviewedSplit, type LaunchReceipt } from '../src/domain/pipelines'
import { activePolicy, byId } from '../src/domain/types'
import { submitChallenger } from '../src/domain/releases'
import { atomic, database, persistShared, readShared, trustReceipt } from './workspace'
import {
  getLaunch,
  pipelineCapability,
  PipelineError,
  resolveLaunch,
  updateLaunch,
} from './pipelines'
import { cloudReader, type Job, type Read } from './vertexOutput'
import { receiptFingerprint } from './submission'
import { inspectLaunch, reconcileLaunch, type VerifiedRun } from './managedRuns'

export function experiment(id: string): Exploration {
  const row = database().prepare('SELECT body FROM explorations WHERE id=?').get(id)
  if (!row) throw new PipelineError('Unknown exploration.', 404)
  return JSON.parse(String(row.body))
}
export function experiments(project: string): Exploration[] {
  return database()
    .prepare('SELECT body FROM explorations WHERE project=? ORDER BY rowid DESC')
    .all(project)
    .map((row) => JSON.parse(String(row.body)))
}
function save(e: Exploration): void {
  database()
    .prepare('UPDATE explorations SET body=? WHERE id=?')
    .run(JSON.stringify(e), e.request.id)
}
export function startExploration(request: ExplorationRequest, now = Date.now()): Exploration {
  return atomic(() => {
    if (database().prepare('SELECT 1 FROM explorations WHERE id=?').get(request.id)) {
      const earlier = experiment(request.id)
      if (!isDeepStrictEqual(request, earlier.request))
        throw new PipelineError('Exploration ID already has a different budget or selection.')
      return earlier
    }
    const db = readShared().db,
      p = byId(db.projects, request.review.project)
    const cap = pipelineCapability(db, p),
      policy = activePolicy(db, p)
    if (!cap.ready || !isDeepStrictEqual(reviewedSplit(cap, p.id), request.review))
      throw new PipelineError(cap.reason || 'The reviewed split or policy has changed.')
    const trials: LiveTrial[] = [],
      selected = new Set<string>()
    if (request.allVersions) {
      const available = cap.entries.filter((entry) => entry.status === 'enabled').map((entry) => entry.id)
      if (request.perFamily !== 1 || request.sampler ||
          !isDeepStrictEqual(available.sort(), [...request.versions].sort()))
        throw new PipelineError('The enabled pipeline versions changed. Review the catalog again.')
    }
    for (const version of request.versions) {
      const entry = cap.entries.find((v) => v.id === version)
      if (entry?.status !== 'enabled') throw new PipelineError(entry?.reason || 'Unknown recipe.')
      if (!request.allVersions && selected.has(entry.family))
        throw new PipelineError('Choose one version per model family.')
      selected.add(entry.family)
      for (const parameters of configurations(
        entry.qualification?.parameters ?? {},
        request.perFamily,
        request.sampler,
      )) {
        const id =
          'ml-trial-' +
          createHash('sha256')
            .update(request.id + '/' + trials.length)
            .digest('hex')
            .slice(0, 40)
        const receipt = resolveLaunch({ ...request.review, id, version }, 'trial', {
          experiment: request.id,
          parameters,
        })
        trials.push({
          id,
          run: receipt.run,
          recipe: recipeIdentity(entry),
          parameters,
          state: 'queued',
        })
      }
    }
    if (request.sampler && trials.length < 2)
      throw new PipelineError('Sampler needs at least two configurations to compare.')
    const counts = cap.assignment!.publishedAudit!.counts.validation
    const e: Exploration = {
      request,
      target: p.target,
      horizon: p.horizon,
      metric: policy.metric,
      direction: policy.direction,
      scorer: 'scoring-v1',
      seed: 42,
      created: now,
      deadline: now + request.minutes * 60000,
      counts: { rows: counts.rows, patients: counts.patients, positives: counts.positives },
      trials,
      state: 'running',
    }
    database()
      .prepare('INSERT INTO explorations VALUES(?,?,?)')
      .run(request.id, p.id, JSON.stringify(e))
    return e
  })
}
type Inspect = (receipt: LaunchReceipt, readOnly: boolean) => Promise<VerifiedRun>
type Cancel = (
  receipt: LaunchReceipt,
  deadline: number,
) => Promise<'pending' | 'completed' | 'stopped'>
export function stopExploration(id: string, now = Date.now()): Exploration {
  return atomic(() => {
    const e = experiment(id)
    if (e.stopRequestedAt !== undefined || e.state !== 'running') return e
    e.stopRequestedAt = now
    for (const trial of e.trials) {
      if (trial.state !== 'queued') continue
      trial.state = 'cancelled'
      trial.error = 'Stopped before submission.'
      updateLaunch(trial.id, 'failed', 'pending', trial.error)
    }
    if (!e.trials.some((trial) => trial.state === 'running')) e.state = 'review'
    save(e)
    return e
  })
}

export async function cancelTrial(
  receipt: LaunchReceipt,
  deadline: number,
  read: Read,
  now = Date.now(),
): ReturnType<Cancel> {
  const url = new URL('https://' + receipt.region + '-aiplatform.googleapis.com/v1/' + receipt.run)
  const remote = await read(url)
  // A create in flight may outlive the cancellation request.
  if (remote.status === 404) return now - deadline > 100000 ? 'stopped' : 'pending'
  if (!remote.ok) throw Error('Could not read the Vertex job to confirm cancellation.')
  const job: Job = await remote.json()
  if (
    job.name !== receipt.run ||
    job.serviceAccount !== receipt.runner ||
    job.labels?.ml_receipt !== receiptFingerprint(receipt)
  ) {
    const error = 'The Vertex job differs from the reserved trial.'
    updateLaunch(receipt.request.id, 'failed', 'pending', error)
    throw Error(error)
  }
  switch (job.state) {
    case 'PIPELINE_STATE_SUCCEEDED':
      return job.endTime && Date.parse(job.endTime) <= deadline ? 'completed' : 'stopped'
    case 'PIPELINE_STATE_FAILED':
    case 'PIPELINE_STATE_CANCELLED':
    case 'PIPELINE_STATE_EXPIRED':
      return 'stopped'
    case 'PIPELINE_STATE_CANCELLING':
      return 'pending'
    default: {
      const response = await read(new URL(url + ':cancel'), { method: 'POST' })
      if (!response.ok && response.status !== 409) throw Error('Vertex cancellation is pending.')
      return 'pending'
    }
  }
}
export async function advanceExploration(
  id: string,
  inspect: Inspect,
  cancel: Cancel,
  now = Date.now(),
): Promise<void> {
  const active = atomic(() => {
    const e = experiment(id)
    if (e.state !== 'running') return []
    let slots = e.request.concurrency - e.trials.filter((t) => t.state === 'running').length
    for (const t of e.trials.filter((t) => t.state === 'queued')) {
      if (now >= e.deadline) {
        t.state = 'failed'
        t.error = 'Time budget expired before submission.'
        updateLaunch(t.id, 'failed', 'pending', t.error)
      } else if (slots > 0) {
        t.state = 'running'
        slots--
      }
    }
    save(e)
    return e.trials.filter((t) => t.state === 'running').map((t) => t.id)
  })
  await Promise.all(
    active.map(async (trialId) => {
      const receipt = getLaunch(trialId)!.receipt
      let update: Partial<LiveTrial>
      try {
        const e = experiment(id)
        const deadline = Math.min(e.deadline, e.stopRequestedAt ?? e.deadline)
        const stopping = e.stopRequestedAt !== undefined
        const expiry = stopping || now >= deadline ? await cancel(receipt, deadline) : undefined
        if (expiry === 'stopped')
          update = stopping
            ? { state: 'cancelled', error: 'Stopped by operator.' }
            : { state: 'failed', error: 'Time budget expired.' }
        else if (expiry === 'pending')
          update = { error: 'Waiting for Vertex to confirm cancellation.' }
        else {
          const row = await inspect(receipt, expiry === 'completed')
          if (row.state === 'SUCCEEDED' && row.source && row.report && row.validation) {
            update = {
              state: 'succeeded',
              source: row.source,
              report: row.report,
              result: row.validation,
              seconds: row.seconds,
              fitSeconds: row.fitSeconds,
              error: undefined,
            }
          } else if (row.error || row.failure)
            update = { state: 'failed', error: row.error || row.failure }
          else update = { error: undefined }
        }
      } catch (error) {
        // Keep an ambiguous submission attached to its sole child ID for reconciliation.
        const message =
          error instanceof Error ? error.message : 'Could not reconcile the child execution.'
        update = {
          error: message,
          ...(getLaunch(trialId)?.state === 'failed' && { state: 'failed' as const }),
        }
      }
      atomic(() => {
        const e = experiment(id),
          t = e.trials.find((t) => t.id === trialId)!
        if (t.state === 'running') {
          Object.assign(t, update)
          if (update.state === 'failed' || update.state === 'cancelled')
            updateLaunch(t.id, 'failed', 'pending', t.error)
          save(e)
        }
      })
    }),
  )
  atomic(() => {
    const e = experiment(id)
    if (
      e.state === 'running' &&
      e.trials.every((t) => t.state !== 'queued' && t.state !== 'running')
    ) {
      e.state = 'review'
      save(e)
    }
  })
}
export function finishExploration(
  id: string,
  selection?: { trial: string; reason: string; partial: boolean },
): Exploration {
  return atomic(() => {
    const e = experiment(id)
    if (e.nomination && selection && e.nomination.trial === selection.trial) return e
    if (!selection && e.state === 'closed') return e
    if (e.state !== 'review')
      throw new PipelineError('The exploration is still running or its decision is frozen.')
    if (selection) {
      const ranked = eligibleTrials(e),
        t = ranked.find((t) => t.id === selection.trial)
      if (!t?.report || !t.source)
        throw new PipelineError('Choose a verified trial on the same validation population.')
      if (ranked.length !== e.trials.length && !selection.partial)
        throw new PipelineError('Acknowledge partial results.')
      if (t !== ranked[0] && !selection.reason.trim())
        throw new PipelineError('Record a reason for choosing another trial.')
      const db = readShared().db
      trustReceipt('nominee:' + t.run, { source: t.source, report: t.report })
      const model = submitChallenger(db, e.request.review.project, t.report, Date.now(), t.source)
      model.parameters = { ...t.parameters }
      persistShared(db)
      e.nomination = { ...selection, model: model.id }
      e.state = 'nominated'
    } else e.state = 'closed'
    save(e)
    return e
  })
}
let ticking = false
export async function tickExplorations(): Promise<void> {
  if (ticking) return
  ticking = true
  try {
    const rows = database()
      .prepare("SELECT id FROM explorations WHERE json_extract(body,'$.state')='running'")
      .all()
    if (!rows.length) return
    const read = await cloudReader()
    await Promise.all(
      rows.map((row) =>
        advanceExploration(
          String(row.id),
          (r, readOnly) => (readOnly ? inspectLaunch(r, read) : reconcileLaunch(r, read)),
          (r, deadline) => cancelTrial(r, deadline, read),
        ),
      ),
    )
  } finally {
    ticking = false
  }
}
