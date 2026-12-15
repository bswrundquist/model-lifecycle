import type { DashboardResponse, DashboardSnapshot } from '../corporate'
import { latestFirst } from './lifecycle'

export const dashboardPath = (previous?: DashboardSnapshot) =>
  previous?.cursor ? 'state?since=' + encodeURIComponent(previous.cursor) : 'state'

function replace<T extends { id: string }>(rows: T[], changed: T[]) {
  if (!changed.length) return rows
  const index = new Map(rows.map(row => [row.id, row]))
  for (const row of changed) index.set(row.id, row)
  return [...index.values()]
}

// Replace whole records. A cleared error, approval gate or repair state must
// disappear. A full response drops everything the actor can no longer see.
export function applyUpdate(previous: DashboardSnapshot | undefined, update: DashboardResponse): DashboardSnapshot {
  if (!update.partial) return { ...update, runs: [...update.runs].sort(latestFirst) }
  if (!previous) throw Error('Refresh the workspace to load your initial dashboard.')
  return {
    ...previous,
    cursor: update.cursor,
    sync: update.sync,
    runs: update.runs.length ? replace(previous.runs, update.runs).sort(latestFirst) : previous.runs,
    champions: replace(previous.champions, update.champions),
    pipelines: replace(previous.pipelines, update.pipelines),
  }
}
