import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../../server/catalog'
import type { Context } from '../../server/workbench/core'
import { coordinate, tick } from '../../server/workbench/coordinator'
import { every, WorkerMonitor, type WorkerSignal } from '../../server/workbench/monitor'

function fixture(seconds?: string) {
  const now = Date.parse('2026-11-20T12:00:00.000Z')
  const events: WorkerSignal[] = []
  const clock = { now }
  const sample = { pending: 0, quarantined: 0, oldestPendingAt: null as string | null }
  const store = { diagnostics: async () => sample }
  const restart = () =>
    new WorkerMonitor(
      seconds,
      () => clock.now,
      (e) => events.push(e),
    )
  const monitor = restart()
  return { monitor, events, clock, sample, store, restart }
}

test('worker backlog limit accepts only whole seconds in range', () => {
  for (const input of ['', ' ', '29', '-90', '30.1', '5e2', 'Infinity', '86401'])
    assert.throws(() => new WorkerMonitor(input), /WB_BACKLOG_SECONDS/)
  for (const input of ['30', '86400']) assert.doesNotThrow(() => new WorkerMonitor(input))
})

test('oldest pending age drives alerts, cooldown and recovery independently of depth', async () => {
  const { monitor, events, clock, store, sample } = fixture()
  sample.pending = 70
  sample.oldestPendingAt = new Date(clock.now - 300_000).toISOString()
  await monitor.check(store)
  assert.equal(events.length, 0)
  clock.now += 1000
  await monitor.check(store)
  assert.deepEqual(events[0], {
    operation: 'projection',
    source: 'backlog',
    severity: 'ERROR',
    status: 'backlog',
    correlation: events[0].correlation,
    measuredAt: new Date(clock.now).toISOString(),
    oldestPendingSeconds: 301,
    pending: 70,
    quarantined: 0,
  })
  sample.pending = 2
  clock.now += 299_999
  await monitor.check(store)
  assert.equal(events.length, 1)
  clock.now += 1
  await monitor.check(store)
  assert.equal(events[1].pending, 2)
  assert.equal(events[1].oldestPendingSeconds, 601)
  // A concurrent projector can drain the outbox between the count and timestamp queries.
  sample.oldestPendingAt = null
  await monitor.check(store)
  sample.pending = 0
  await monitor.check(store)
  assert.deepEqual(
    events.map((e) => e.status),
    ['backlog', 'backlog', 'recovered'],
  )
  assert.equal(new Set(events.map((e) => e.correlation)).size, 1)
  assert.equal(events[2].pending, 2)
  assert.equal(events[2].oldestPendingSeconds, 0)
  assert.equal(events[2].severity, 'INFO')
})

test('new quarantine counts alert immediately and only once per process, including restart', async () => {
  const { monitor, events, clock, store, sample, restart } = fixture('30')
  sample.quarantined = 4
  await monitor.check(store)
  clock.now += 600_000
  await monitor.check(store)
  sample.quarantined++
  await monitor.check(store)
  await monitor.check(store)
  await restart().check(store)
  assert.deepEqual(
    events.map((e) => e.quarantined),
    [4, 5, 5],
  )
  assert.ok(
    events.every((e) => e.status === 'quarantined' && e.severity === 'ERROR' && e.operation === 'projection'),
  )
  sample.pending = 1
  sample.oldestPendingAt = new Date(clock.now - 31_000).toISOString()
  await monitor.check(store)
  assert.equal(events.at(-1)?.status, 'backlog')
})

test('projector, diagnostic, scheduler and task failures throttle separately and never echo inputs', async () => {
  const { monitor, events, clock, store } = fixture()
  const unsafe = 'gs://sensitive-name/location Bearer private-token analyst@example.test'
  const fail = async (): Promise<never> => {
    throw Error(unsafe)
  }
  for (const elapsed of [0, 60_000, 299_999, 300_000]) {
    clock.now = elapsed
    await monitor.observe('projector', fail)
    await monitor.check({ diagnostics: fail })
    await monitor.observe('scheduler', fail)
    monitor.task(unsafe, true)
  }
  assert.equal(events.length, 8)
  assert.ok(events.every((e) => e.severity === 'ERROR' && e.status === 'failed'))
  assert.deepEqual(
    events.slice(0, 4).map((e) => e.operation),
    ['projection', 'projection', 'coordination', 'coordination'],
  )
  await monitor.observe('projector', async () => {})
  await monitor.check(store)
  await monitor.observe('scheduler', async () => {})
  monitor.task(unsafe, false)
  assert.equal(events.length, 12)
  for (const recovery of events.slice(-4)) {
    assert.equal(recovery.status, 'recovered')
    assert.equal(recovery.severity, 'INFO')
    assert.equal(events.filter((e) => e.correlation === recovery.correlation).length, 3)
  }
  assert.doesNotMatch(JSON.stringify(events), /Bearer|private-token|gs:\/\/|sensitive-name|analyst/)
})

test('scheduler stops promptly after a failed poll and waits for active checks on shutdown', async () => {
  const { monitor, events } = fixture()
  const stop = new AbortController()
  const due = async () => {
    stop.abort()
    throw Error('sensitive poll error')
  }
  await coordinate({ mode: 'local', store: { due } } as unknown as Context, stop.signal, monitor)
  assert.equal(events[0].source, 'scheduler')
  assert.equal(events[0].status, 'failed')
  assert.doesNotMatch(JSON.stringify(events), /sensitive/)
  let checked = 0
  const active = new AbortController()
  const loop = every(active.signal, 60_000, async () => {
    await Promise.resolve()
    checked++
  })
  active.abort()
  assert.equal(checked, 0)
  await loop
  assert.equal(checked, 1)
})

test('coordination alerts only after retries exhaust and the paused task is committed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'monitor-'))
  const store = createStore({ kind: 'sqlite', path: join(root, 'test.sqlite') })
  t.after(async () => {
    await store.close()
    await rm(root, { recursive: true, force: true })
  })
  const ctx: Context = {
    root,
    store,
    mode: 'local',
    healthpipe: root,
    catalog: { project: 'test', queryProject: 'test', location: 'local', dataset: 'test' },
  }
  const { monitor, events } = fixture()
  const id = 'run-fc51ba77-6ec2-49ad-aae8-ab4eaeb547b7'
  const task = { id, kind: 'decision', actor: 'local', due: 0, failures: 0 }
  await store.transaction((tx) => {
    tx.put(
      'run',
      id,
      {
        id,
        operationId: 'op-synthetic',
        actor: 'local',
        model: 'test',
        environment: 'dev',
        execution: 'succeeded',
        request: {},
        timeline: [],
        resolved: { binding: { id: 'missing' }, settings: { retries: 1 } },
      },
      { project: false, model: 'test', environment: 'dev' },
    )
    tx.put('work', id, task, { project: false })
  })
  await tick(ctx, id, monitor)
  assert.equal(events.length, 0)
  assert.equal((await store.get<typeof task>('work', id))?.failures, 1)
  await store.transaction((tx) => tx.put('work', id, { ...task, failures: 1 }, { project: false }))
  await tick(ctx, id, monitor)
  assert.equal((await store.get<{ done: boolean }>('work', id))?.done, true)
  await tick(ctx, id, monitor)
  assert.deepEqual(events, [
    {
      operation: 'coordination',
      source: 'task',
      status: 'failed',
      severity: 'ERROR',
      correlation: id,
    },
  ])
})
