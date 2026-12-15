import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import type { Run, Receipt } from '../../src/corporate'
import { appRoot, ensure, type Context } from './core'
import { workerEnv, workerRoot } from './process'
import { workerRequest } from './preflight'
export type Observation = {
  state: 'succeeded' | 'failed' | 'cancelled' | 'running'
  jobState: string
  steps?: Run['steps']
  receipt?: Receipt
  error?: string
  configUri?: string
  trainer?: object
  renderer?: string
}
async function maybe(path: string) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}
export async function localJob(ctx: Context, r: Run, submit: boolean): Promise<Observation> {
  const { pipeline, settings, hash, archiveUri } = r.resolved
  const jobs = join(settings.pipelineRoot, r.model, r.environment),
    dir = join(jobs, r.id)
  const claim = await maybe(join(dir, 'claim.json'))
  const cancel = r.execution === 'cancel requested'
  if (claim) {
    ensure(claim.hash === hash, 'Different job fingerprint at reserved location.', 409)
    const result = await maybe(join(dir, 'result.json'))
    if (result) {
      ensure(result.hash === hash, 'Job result fingerprint mismatch.', 409)
      return {
        state: result.state,
        jobState: result.state,
        receipt: result.receipt.ok ? result.receipt : undefined,
        error: result.receipt.error,
      }
    }
    if (cancel) await writeFile(join(dir, 'cancel'), 'cancel requested')
    const last = (await stat(join(dir, 'heartbeat')).catch(() => null))?.mtimeMs ?? claim.started * 1000
    if (Date.now() - last > 60000) {
      const state = await maybe(join(archiveUri, 'state.json'))
      if (state?.state === 'succeeded') return { state: 'succeeded', jobState: 'succeeded' }
      if (state?.state === 'failed')
        return { state: 'failed', jobState: 'failed', error: 'Trainer failed. Retry as a new attempt.' }
      throw Error('Supervisor heartbeat missing. Reconcile the original execution before retry.')
    }
    return { state: 'running', jobState: 'running' }
  }
  // The worker may stop between reserving the directory and committing the
  // terminal observation. A later grant cannot turn this marker into a fit.
  const markerPath = join(dir, 'cancelled.json')
  let marker = await maybe(markerPath)
  if (marker || !submit) {
    ensure(
      r.jobState !== 'running',
      'The observed job claim is missing. Restore the original job directory and reconcile.',
      409,
    )
    // A detached supervisor may have been spawned just before the worker lost
    // its lease. Race for its exclusive claim directory instead of reporting
    // cancellation while a trainer is still able to start.
    if (!marker) {
      await mkdir(jobs, { recursive: true, mode: 0o700 })
      try {
        await mkdir(dir, { mode: 0o700 })
        marker = { hash, denied: !cancel }
        await writeFile(markerPath, JSON.stringify(marker), { flag: 'wx', mode: 0o600 })
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        marker = await maybe(markerPath)
        if (!marker) {
          if (cancel) await writeFile(join(dir, 'cancel'), 'cancel requested')
          return { state: 'running', jobState: cancel ? 'awaiting cancellation' : 'awaiting claim' }
        }
      }
    }
    ensure(marker.hash === hash, 'Cancellation marker fingerprint mismatch.', 409)
    return marker.denied
      ? { state: 'failed', jobState: 'not submitted', error: 'Authorization changed before submission.' }
      : { state: 'cancelled', jobState: 'cancelled before creation' }
  }
  await mkdir(jobs, { recursive: true, mode: 0o700 })
  const checkout = await workerRoot(ctx, pipeline)
  const child = spawn(join(checkout, '.venv/bin/python'), [join(appRoot, 'workbench/supervise.py'), dir], {
    detached: true,
    cwd: checkout,
    stdio: ['pipe', 'ignore', 'ignore'],
    env: workerEnv(checkout),
  })
  const script = join(
    appRoot,
    'workbench',
    pipeline.adapter === 'legacy-v1' ? 'legacy.py' : 'runtime/worker.py',
  )
  const body = {
    ...workerRequest(r),
    root: ctx.root,
    config: r.resolved.config,
    registration: r.resolved.dataset,
  }
  await new Promise<void>((ok, bad) => {
    child.once('error', bad)
    child.stdin!.on('error', bad)
    child.stdin!.end(
      JSON.stringify({
        hash,
        archive: archiveUri,
        body,
        script,
        deadline: Date.parse(r.startedAt!) / 1000 + settings.timeoutSeconds,
      }),
      ok,
    )
  })
  child.unref()
  return { state: 'running', jobState: 'submission pending' }
}
