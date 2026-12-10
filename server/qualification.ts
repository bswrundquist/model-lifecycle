import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { activeBinding } from '../src/domain/bindings'
import { reviewedSplit, type CatalogEntry, type LaunchReceipt } from '../src/domain/pipelines'
import { byId } from '../src/domain/types'
import { atomic, database, readShared } from './workspace'
import {
  getLaunch,
  pipelineCapability,
  PipelineError,
  resolveLaunch,
  templateDigest,
} from './pipelines'
import { cloudReader } from './vertexOutput'
import { reconcileLaunch } from './managedRuns'

const exec = promisify(execFile)
export async function validateTemplate(
  version: string,
  project: string,
): Promise<Record<string, number>> {
  const db = readShared().db
  const entry = pipelineCapability(db, byId(db.projects, project)).entries.find(
    (v) => v.id === version,
  )
  if (!entry || !['draft', 'enabled'].includes(entry.status) || entry.source === 'Built-in')
    throw Error('Select a registered template on the current Dev binding.')
  templateDigest(entry.template)
  const { stdout } = await exec(
    'uv',
    [
      'run',
      '--with',
      'pyyaml==6.0.2',
      'vertex/template_spec.py',
      entry.template,
      activeBinding('dev').runner,
    ],
    { timeout: 90000 },
  ).catch((error: unknown) => {
    if (error instanceof Error && 'stderr' in error) {
      const detail = String(error.stderr).trim().split('\n').at(-1)
      throw new PipelineError(detail || 'Could not read this template on the Dev runner.', 422)
    }
    throw error
  })
  return parseConfiguration(JSON.parse(stdout))
}

export async function qualify(
  version: string,
  project: string,
  requestId?: string,
): Promise<LaunchReceipt> {
  if (requestId) {
    const previous = getLaunch(requestId)
    if (previous) {
      if (
        previous.receipt.kind !== 'qualification' ||
        previous.receipt.recipe.id !== version ||
        previous.receipt.request.project !== project
      )
        throw Error('The request ID already belongs to another qualification.')
      return previous.receipt
    }
  }
  const db = readShared().db,
    cap = pipelineCapability(db, byId(db.projects, project))
  const entry = cap.entries.find((v) => v.id === version)
  if (
    !cap.ready ||
    !entry ||
    !['draft', 'enabled'].includes(entry.status) ||
    entry.source === 'Built-in'
  )
    throw Error(cap.reason || entry?.reason || 'Select a registered team template and split.')
  const parameters = await validateTemplate(version, project)
  const id = requestId || 'ml-qual-' + randomUUID()
  if (!/^ml-qual-[a-z0-9-]{1,80}$/.test(id)) throw Error('Invalid qualification request ID.')
  return atomic(() => {
    const receipt = resolveLaunch(
      { ...reviewedSplit(cap, project), id, version },
      'qualification',
      { parameters },
    )
    database()
      .prepare('INSERT OR REPLACE INTO pipeline_qualifications VALUES(?,?,?)')
      .run(version, project, JSON.stringify({ run: receipt.run }))
    return receipt
  })
}
export function parseConfiguration(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error('Invalid training parameter defaults.')
  const result: Record<string, number> = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'number' || !Number.isFinite(v))
      throw Error('Training parameters require finite numeric defaults.')
    result[k] = v
  }
  return result
}
export async function checkQualification(receipt: LaunchReceipt): Promise<boolean> {
  const row = await reconcileLaunch(receipt, await cloudReader())
  const error = row.failure || row.error
  const qualification: CatalogEntry['qualification'] = {
    run: receipt.run,
    ...(error && { error }),
    ...(row.source && { source: row.source }),
  }
  database()
    .prepare(
      `UPDATE pipeline_qualifications SET body=? WHERE version=? AND project=?
       AND json_extract(body,'$.run')=? AND json_extract(body,'$.source') IS NULL`,
    )
    .run(
      JSON.stringify({
        ...qualification,
        parameters: receipt.parameters,
        validation: row.validation,
      }),
      receipt.recipe.id,
      receipt.request.project,
      receipt.run,
    )
  if (error) throw Error(error)
  return Boolean(row.source)
}
