import { useSyncExternalStore } from 'react'
import type { Database } from './types'
import { advance } from './engine'
import { makeSeed } from './seed'
import { parseWorkspace } from './migration'

const legacy = 'model-lifecycle.workspace.v2'
const backup = legacy + '.original'
const marker = 'model-lifecycle.migration.v3'
const recovered = 'model-lifecycle.recovered.v3'
const demoKey = 'model-lifecycle.demo.v3'
export const workspaceMode =
  new URLSearchParams(location.search).get('workspace') === 'demo' ? 'demo' : 'live'
const lock = 'model-lifecycle.' + workspaceMode + '.v3'
const headers = { 'X-Model-Lifecycle': 'workspace' }
const listeners = new Set<() => void>()
let current: Database
let version = 0
let conflict = false
export function workspaceUrl(mode: 'live' | 'demo', hash?: string): string {
  return (
    (mode === 'demo' ? '/?workspace=demo' : '/') + (hash ?? (location.hash || '#/hospitalization-30d/overview'))
  )
}
export function browserRecoveryOptions() {
  try {
    const hasLegacy = !!localStorage.getItem(legacy)
    return { legacy: hasLegacy, backup: hasLegacy || !!(localStorage.getItem(backup) || localStorage.getItem(demoKey)) }
  } catch {
    return { legacy: false, backup: false }
  }
}
export function exportOriginal(latest = false): void {
  const bytes =
    (latest ? localStorage.getItem(legacy) : localStorage.getItem(backup)) ??
    localStorage.getItem(legacy) ??
    localStorage.getItem(demoKey)
  if (!bytes) return
  const link = document.createElement('a'),
    url = URL.createObjectURL(new Blob([bytes], { type: 'application/json' }))
  link.href = url
  link.download = latest ? 'model-lifecycle-current-browser.json' : 'model-lifecycle-browser-backup.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
function publish(db: Database): void {
  current = db
  listeners.forEach((fn) => fn())
}
async function exclusive<T>(work: () => T | Promise<T>): Promise<T> {
  return navigator.locks ? await navigator.locks.request(lock, work) : await work()
}
async function accept(response: Response): Promise<{ stripped?: unknown }> {
  const data = await response.json()
  if (!response.ok) throw Error(data.error || 'The shared workspace is unavailable.')
  if (Number.isInteger(data.version) && data.version >= version) {
    version = data.version
    publish(data.db)
  }
  return data
}
const strippedKey = 'ml.migration-stripped'
/** Handoffs whose unrecorded results the server removed during browser history migration. */
export function migrationStripped(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(strippedKey) ?? '[]')
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}
export function dismissMigrationStripped(): void {
  localStorage.removeItem(strippedKey)
}
async function refresh(): Promise<void> {
  const response = await fetch('/api/workspace', {
    headers: { ...headers, 'If-None-Match': String(version) },
    cache: 'no-store',
  })
  if (response.status !== 304) await accept(response)
}
export function useSharedAfterRecovery(): void {
  const raw = localStorage.getItem(legacy)
  if (!raw) {
    location.reload()
    return
  }
  localStorage.setItem(recovered, raw)
  if (!localStorage.getItem(backup)) localStorage.setItem(backup, raw)
  localStorage.setItem(marker, 'use-shared')
  location.reload()
}
function checkLegacy(): void {
  if (
    localStorage.getItem(marker) === 'use-shared' &&
    localStorage.getItem(legacy) === localStorage.getItem(recovered)
  )
    return
  if (
    conflict ||
    (localStorage.getItem(marker) && localStorage.getItem(legacy) !== localStorage.getItem(backup))
  ) {
    conflict = true
    throw Error(
      'An older tab changed the original workspace. Close the old tab and export the browser history for reconciliation.',
    )
  }
}
export async function initialize(): Promise<void> {
  await exclusive(async () => {
    if (workspaceMode === 'demo') {
      const raw = localStorage.getItem(demoKey)
      const db = raw ? parseWorkspace(raw) : makeSeed()
      db.mode = 'demo'
      if (!raw) localStorage.setItem(demoKey, JSON.stringify(db))
      publish(db)
      return
    }
    await refresh()
    const raw = localStorage.getItem(legacy)
    checkLegacy()
    if (!raw || localStorage.getItem(marker)) return
    const original = localStorage.getItem(backup)
    if (original && original !== raw)
      throw Error(
        'The original browser data changed during migration. Both copies are available for recovery.',
      )
    localStorage.setItem(backup, raw)
    parseWorkspace(raw)
    for (let n = 0; n < 4; n++) {
      const res = await fetch('/api/workspace/migrate', {
        method: 'POST',
        headers: { ...headers, 'If-Match': String(version) },
        body: raw,
      })
      if (res.status === 409) {
        await refresh()
        continue
      }
      const { stripped } = await accept(res)
      // Kept until dismissed: the migration runs once, so this is the only time the server reports it.
      if (Array.isArray(stripped) && stripped.length) localStorage.setItem(strippedKey, JSON.stringify(stripped))
      if (localStorage.getItem(legacy) !== raw)
        throw Error(
          'An older tab wrote during migration. Recover the original and current browser copies.',
        )
      localStorage.setItem(marker, 'complete')
      return
    }
    throw Error('Shared history changed during migration. Reload to retry with the saved original.')
  })
}
export const useDatabase = () =>
  useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    () => current,
  )
export function transaction<T>(action: (db: Database) => T): Promise<T> {
  return exclusive(async () => {
    if (workspaceMode === 'demo') {
      const draft = parseWorkspace(localStorage.getItem(demoKey)!)
      const result = action(draft)
      advance(draft)
      localStorage.setItem(demoKey, JSON.stringify(draft))
      publish(draft)
      return result
    }
    checkLegacy()
    for (let n = 0; n < 5; n++) {
      await refresh()
      const draft = structuredClone(current),
        result = action(draft)
      advance(draft)
      if (JSON.stringify(draft) === JSON.stringify(current)) return result
      const res = await fetch('/api/workspace', {
        method: 'PUT',
        headers: { ...headers, 'If-Match': String(version) },
        body: JSON.stringify(draft),
      })
      if (res.status === 409) continue
      await accept(res)
      return result
    }
    throw Error('Another user updated this model. Reopen the comparison and retry.')
  })
}
export async function resetDatabase(): Promise<void> {
  if (workspaceMode !== 'demo') throw Error('Open the demo workspace to reset its examples.')
  await exclusive(() => {
    const db = makeSeed()
    localStorage.setItem(demoKey, JSON.stringify(db))
    publish(db)
  })
}
window.addEventListener('storage', (event) => {
  if (workspaceMode === 'demo' && event.key === demoKey) {
    if (!event.newValue) {
      location.reload()
      return
    }
    const next = parseWorkspace(event.newValue)
    if (next.policies[0]?.id !== current?.policies[0]?.id) {
      const base = history.state?.base
      history.replaceState(null, '', typeof base === 'string' && base.startsWith('#/') ? base : location.href)
      location.reload()
      return
    }
    publish(next)
  }
  if (workspaceMode === 'live' && event.key === legacy) location.reload()
})
export function startClock(onError: (message: string) => void): () => void {
  let busy = false
  const tick = async () => {
    if (busy || document.hidden) return
    busy = true
    try {
      if (workspaceMode === 'live') await exclusive(refresh)
      else if (advance(structuredClone(current))) await transaction(() => undefined)
    } catch (e) {
      onError(e instanceof Error ? e.message : 'Workspace synchronization failed.')
    } finally {
      busy = false
    }
  }
  const timer = window.setInterval(tick, workspaceMode === 'demo' ? 800 : 4000)
  document.addEventListener('visibilitychange', tick)
  window.addEventListener('focus', tick)
  return () => {
    clearInterval(timer)
    document.removeEventListener('visibilitychange', tick)
    window.removeEventListener('focus', tick)
  }
}
