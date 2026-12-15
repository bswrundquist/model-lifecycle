import { setTimeout as delay } from 'node:timers/promises'
import type { Store } from '../catalog'
import { uid } from './core'

type Source = 'projector' | 'diagnostics' | 'scheduler' | 'task' | 'backlog' | 'quarantine'
type Counts = { measuredAt: string; pending: number; oldestPendingSeconds: number; quarantined: number }
export type WorkerSignal = {
  operation: 'projection' | 'coordination'
  source: Source
  status: 'failed' | 'backlog' | 'quarantined' | 'recovered'
  severity: 'ERROR' | 'INFO'
  correlation: string
} & Partial<Counts>

function write(signal: WorkerSignal) {
  const line = JSON.stringify(signal)
  if (signal.severity === 'ERROR') console.error(line)
  else console.info(line)
}

// Never overlap samples or leave an idle timer holding up worker shutdown.
export async function every(signal: AbortSignal, ms: number, run: () => Promise<void>) {
  while (!signal.aborted) {
    await run()
    try {
      await delay(ms, undefined, { signal })
    } catch (error) {
      if (!signal.aborted) throw error
    }
  }
}

export class WorkerMonitor {
  private readonly threshold: number
  private readonly incidents = new Map<string, { last: number; correlation: string }>()
  private quarantineCount = 0
  private counts?: Counts

  constructor(
    seconds: string | undefined,
    private readonly clock = Date.now,
    private readonly emit: (signal: WorkerSignal) => void = write,
  ) {
    this.threshold = Number(seconds ?? '300')
    if (!/^\d+$/.test(seconds ?? '300') || this.threshold < 30 || this.threshold > 86400)
      throw Error('WB_BACKLOG_SECONDS must be a whole number between 30 and 86400.')
  }

  // Only application-generated run UUIDs can become correlations. Never log exceptions or inputs.
  private report(source: Source, problem: boolean, id?: string) {
    const key = id ? 'task:' + id : source
    const previous = this.incidents.get(key)
    const now = this.clock()
    if (!problem && !previous) return
    if (problem && previous && now - previous.last < 300_000) return
    const correlation =
      previous?.correlation ?? (id && /^run-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id) ? id : uid())
    if (!problem) this.incidents.delete(key)
    else if (source !== 'quarantine') this.incidents.set(key, { last: now, correlation })
    this.emit({
      ...this.counts,
      operation: source === 'scheduler' || source === 'task' ? 'coordination' : 'projection',
      source,
      severity: problem ? 'ERROR' : 'INFO',
      status: !problem
        ? 'recovered'
        : source === 'quarantine'
          ? 'quarantined'
          : source === 'backlog'
            ? 'backlog'
            : 'failed',
      correlation,
    })
  }

  task(id: string, paused: boolean) {
    this.report('task', paused, id)
  }

  async observe(source: 'projector' | 'scheduler' | 'diagnostics', run: () => Promise<unknown>) {
    try {
      await run()
    } catch {
      this.report(source, true)
      return
    }
    this.report(source, false)
  }

  async check(store: Pick<Store, 'diagnostics'>) {
    await this.observe('diagnostics', async () => {
      const { pending, quarantined, oldestPendingAt } = await store.diagnostics()
      const now = this.clock()
      // The last event can clear between the count and the oldest-event read.
      const age =
        pending && oldestPendingAt !== null
          ? Math.max(0, Math.floor((now - Date.parse(oldestPendingAt)) / 1000))
          : 0
      if (![pending, quarantined, age].every((v) => Number.isSafeInteger(v) && v >= 0))
        throw Error('Invalid projection diagnostics.')
      this.counts = {
        measuredAt: new Date(now).toISOString(),
        pending,
        oldestPendingSeconds: age,
        quarantined,
      }
      this.report('backlog', age > this.threshold)
      // Quarantine entries are immutable. Each increase warrants its own alert.
      if (quarantined > this.quarantineCount) {
        this.quarantineCount = quarantined
        this.report('quarantine', true)
      }
      // Paused runs can remain untouched indefinitely. Bound local correlation history.
      for (const [key, incident] of this.incidents)
        if (key.startsWith('task:') && now - incident.last > 86_400_000) this.incidents.delete(key)
    })
  }
}
