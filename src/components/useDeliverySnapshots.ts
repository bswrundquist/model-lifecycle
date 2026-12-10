import { useEffect, useState } from 'react'
import { byId, type Database, type Project } from '../domain/types'
import { registerReceipt, validateReceipt } from '../domain/published'
import { transaction } from '../domain/store'
import { resourcesFor } from '../domain/cloud'
import { activeBinding, matchesBinding } from '../domain/bindings'

export function useDeliverySnapshots(db: Database, project: Project, visible = true) {
  const [error, setError] = useState('')
  const b = activeBinding('dev'),
    key = 'gs://' + b.dataBucket + '/' + project.id + '/model_data/',
    scope = b.revision + '|' + key
  const cursor =
    project.deliveryCursors?.[scope] ?? (b.revision.startsWith('dev-shared-') ? (project.deliveryCursor ?? 0) : 0)
  const enabled =
    visible &&
    db.mode === 'live' &&
    project.id === 'hospitalization-30d' &&
    matchesBinding(resourcesFor(project, 'dev'), b) &&
    project.monthlySnapshotSync !== false &&
    db.datasets.some((d) => d.projectId === project.id && d.published && !d.published.sourceSnapshot && d.uri === key)
  useEffect(() => {
    setError('')
    if (!enabled) return
    let stopped = false
    let busy = false
    let timer: number
    const controller = new AbortController()
    async function sync() {
      clearTimeout(timer)
      if (busy || document.hidden || stopped) return
      busy = true
      try {
        const response = await fetch(
          '/api/dataset-snapshots?binding=' + encodeURIComponent(b.revision) + '&after=' + cursor,
          {
            method: 'POST',
            headers: { 'X-Model-Lifecycle': 'workspace' },
            signal: controller.signal,
          },
        )
        const payload = await response.json()
        if (!response.ok) throw Error(payload.error || 'Delivery sync failed.')
        if (!Array.isArray(payload.receipts) || payload.next !== cursor + payload.receipts.length)
          throw Error('Invalid delivery feed.')
        if (payload.receipts.length && !stopped)
          await transaction((state) => {
            const p = byId(state.projects, project.id)
            if (stopped || !state.datasets.some((d) => d.projectId === p.id && !d.published?.sourceSnapshot && d.uri === key)) return
            if (
              (p.deliveryCursors?.[scope] ??
                (b.revision.startsWith('dev-shared-') ? (p.deliveryCursor ?? 0) : 0)) !== cursor ||
              p.monthlySnapshotSync === false
            )
              return
            for (const raw of payload.receipts) {
              const receipt = validateReceipt(raw, p)
              if (receipt.snapshot.root + '/model_data/' !== key)
                throw Error('Unexpected source in the monthly snapshot feed.')
              registerReceipt(state, p, raw)
            }
            p.deliveryCursors = { ...p.deliveryCursors, [scope]: payload.next }
          })
        if (!stopped) setError(payload.error ?? '')
      } catch (e) {
        if (!stopped) setError(e instanceof Error ? e.message : 'Delivery sync failed.')
      } finally {
        busy = false
        if (!stopped && !document.hidden) timer = window.setTimeout(sync, 60000)
      }
    }
    document.addEventListener('visibilitychange', sync)
    void sync()
    return () => {
      document.removeEventListener('visibilitychange', sync)
      stopped = true
      controller.abort()
      clearTimeout(timer)
    }
  }, [enabled, project.id, cursor, scope, key, b])
  return enabled ? error : ''
}
