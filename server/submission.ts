import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { activeBinding } from '../src/domain/bindings'
import type { LaunchReceipt } from '../src/domain/pipelines'
import { byId } from '../src/domain/types'
import { getLaunch, pipelineCapability, PipelineError, sameProjectRoute, updateLaunch } from './pipelines'
import { readShared } from './workspace'

const exec = promisify(execFile)
/** One serialization for the Vertex label on submission and subsequent inspection. */
export function serializedReceipt(receipt: LaunchReceipt): string {
  function sorted(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sorted)
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, sorted(v)]),
      )
    return value
  }
  return JSON.stringify(sorted(receipt))
}
export function receiptFingerprint(receipt: LaunchReceipt): string {
  return createHash('sha256').update(serializedReceipt(receipt)).digest('hex').slice(0, 63)
}
export type Submit = (receipt: LaunchReceipt, recoverOnly: boolean) => Promise<string>
const send: Submit = async (receipt, recoverOnly) => {
  const { request } = receipt
  const { stdout } = await exec(
    'uv',
    [
      'run',
      'vertex/submit_smoke.py',
      '--job-id',
      request.id,
      '--model-project',
      request.project,
      '--binding',
      request.binding,
      '--canonical-receipt',
      serializedReceipt(receipt),
      ...(recoverOnly ? ['--reconcile-only'] : []),
    ],
    { timeout: 100000 },
  ).catch((error: unknown) => {
    if (error instanceof Error && 'stderr' in error) {
      const detail =
        String(error.stderr).trim().split('\n').at(-1) ||
        'Check the Vertex job and retry its request ID.'
      if ('code' in error && error.code === 3) {
        updateLaunch(request.id, 'failed', 'pending', detail)
        throw new PipelineError(detail, 422)
      }
      throw Error(detail)
    }
    throw error
  })
  return stdout.trim().split('\n')[0]
}
export async function recoverSubmitted(receipt: LaunchReceipt): Promise<void> {
  await send(receipt, true)
  if (getLaunch(receipt.request.id)?.state === 'reserved')
    updateLaunch(receipt.request.id, 'submitted', 'pending')
}
const pending = new Map<string, Promise<string>>()
export async function submitReserved(
  receipt: LaunchReceipt,
  submit: Submit = send,
): Promise<string> {
  const { request } = receipt
  const record = getLaunch(request.id)
  if (!record) throw new PipelineError('Missing launch reservation.')
  if (record.state === 'failed') throw new PipelineError(record.error || 'The Dev job failed.', 422)
  if (record.state !== 'reserved') return receipt.run
  let task = pending.get(request.id)
  if (!task) {
    const db = readShared().db
    if (receipt.stage) {
      // An environment rerun is submitted only while its handoff is current and the binding is active.
      const handoff = (db.environmentHandoffs ?? []).find((h) => h.id === receipt.handoff)
      const latest = (db.environmentHandoffs ?? []).findLast(
        (h) => h.projectId === request.project && h.stage === receipt.stage,
      )
      const stale =
        !handoff || latest?.id !== handoff.id || !!handoff.evaluation ||
        activeBinding(receipt.stage).revision !== request.binding
      task = submit(receipt, stale)
        .then((run) => {
          if (run !== receipt.run && run !== receipt.run.replace(/^projects\/[^/]+/, 'projects/' + receipt.cloudProject))
            throw Error('Vertex returned a different job resource.')
          if (getLaunch(request.id)?.state === 'reserved') updateLaunch(request.id, 'submitted', 'pending')
          return receipt.run
        })
        .finally(() => pending.delete(request.id))
      pending.set(request.id, task)
      return task
    }
    const cap = pipelineCapability(db, byId(db.projects, request.project))
    const entry = cap.entries.find((v) => v.id === request.version) ??
      (receipt.recipe.source === 'Built-in' ? cap.entries.find(v =>
        v.source === 'Built-in' && v.status === 'enabled' && v.template === receipt.recipe.template,
      ) : undefined)
    const recoverOnly =
      !sameProjectRoute(request.binding, request.project, activeBinding('dev')) ||
      !cap.ready ||
      cap.split !== request.split ||
      cap.dataset !== request.dataset ||
      cap.policy !== request.policy ||
      cap.revision !== request.revision ||
      (entry?.status !== 'enabled' &&
        !(receipt.kind === 'qualification' && entry?.status === 'draft'))
    task = submit(receipt, recoverOnly)
      .then((run) => {
        if (
          run !== receipt.run &&
          run !== receipt.run.replace(/^projects\/[^/]+/, 'projects/' + receipt.cloudProject)
        )
          throw Error('Vertex returned a different job resource.')
        if (getLaunch(request.id)?.state === 'reserved')
          updateLaunch(request.id, 'submitted', 'pending')
        return receipt.run
      })
      .finally(() => pending.delete(request.id))
    pending.set(request.id, task)
  }
  return task
}
