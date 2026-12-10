import { releaseModels } from '../domain/releases'
import type { Database } from '../domain/types'
import type { Panel } from './workspace'

export const recordRoutes = {
  release: { path: 'challengers', page: 'challengers', name: 'Challenger', list: 'Open models' },
  assignment: { path: 'data/splits', page: 'data', name: 'Saved split', list: 'Open saved splits' },
  environmentHandoff: {
    path: 'environments',
    page: 'environments',
    name: 'Environment handoff',
    list: 'Open promotion',
  },
  decision: { path: 'decisions', page: 'decisions', name: 'Decision', list: 'Open champion history' },
} as const

export type RecordPanel = { type: keyof typeof recordRoutes; id: string }

export function isRecordPanel(panel?: Panel): panel is RecordPanel {
  return !!panel && Object.hasOwn(recordRoutes, panel.type)
}

export function recordPath(projectId: string, record: RecordPanel): string {
  return (
    '#/' +
    encodeURIComponent(projectId) +
    '/' +
    recordRoutes[record.type].path +
    '/' +
    encodeURIComponent(record.id)
  )
}

export function readRecord(path: string): RecordPanel | undefined {
  for (const type of Object.keys(recordRoutes) as RecordPanel['type'][]) {
    const prefix = recordRoutes[type].path + '/'
    if (!path.startsWith(prefix)) continue
    const segment = path.slice(prefix.length)
    try {
      return { type, id: segment.includes('/') ? '' : decodeURIComponent(segment) }
    } catch {
      return { type, id: '' }
    }
  }
}

export function hasRecord(db: Database, projectId: string, record: RecordPanel): boolean {
  if (!record.id) return false
  if (record.type === 'environmentHandoff')
    return (db.environmentHandoffs ?? []).some((r) => r.id === record.id && r.projectId === projectId)
  const items =
    record.type === 'assignment'
      ? db.assignments
      : record.type === 'decision'
        ? db.decisions
        : releaseModels(db, projectId)
  return items.some((item) => item.projectId === projectId && item.id === record.id)
}
