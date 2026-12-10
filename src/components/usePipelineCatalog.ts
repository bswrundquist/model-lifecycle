import { useEffect, useState } from 'react'
import { useWorkspace } from './workspace'
import { trainingCapability } from '../domain/preflight'
import type { PipelineCapability } from '../domain/pipelines'

export class PipelineRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}
export async function pipelineRequest<T>(
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(path, {
    method,
    signal,
    cache: 'no-store',
    headers: {
      'X-Model-Lifecycle': 'workspace',
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  if (!response.headers.get('Content-Type')?.includes('application/json'))
    throw Error('Open the local workspace server to manage training.')
  const value = await response.json()
  if (!response.ok)
    throw new PipelineRequestError(value.error || 'Pipeline request failed.', response.status)
  return value
}
export function usePipelineCatalog() {
  const { db, p } = useWorkspace()
  const base = trainingCapability(db, p)
  const [counter, refresh] = useState(0)
  const key = JSON.stringify([
    p.id,
    db.mode,
    base.binding,
    base.policy,
    base.revision,
    base.input,
    base.split,
    base.reason,
    counter,
  ])
  const [state, set] = useState<{ key: string; data?: PipelineCapability; error?: string }>()
  useEffect(() => {
    if (db.mode !== 'live') return
    let active = true
    pipelineRequest<PipelineCapability>(
      '/api/vertex/capability?project=' + encodeURIComponent(p.id),
    )
      .then((data) => {
        if (!Array.isArray(data.entries))
          throw Error(
            data.reason || 'Reload the local workspace server to read the pipeline catalog.',
          )
        if (active) set({ key, data })
      })
      .catch((error: Error) => {
        if (active) set({ key, error: error.message })
      })
    return () => {
      active = false
    }
  }, [key, p.id, db.mode])
  return { base, ...(state?.key === key ? state : {}), refresh: () => refresh((v) => v + 1) }
}
