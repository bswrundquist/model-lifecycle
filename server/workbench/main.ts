import { mkdir, realpath } from 'node:fs/promises'
import { createStore } from '../catalog'
import { options } from './core'
import { policy, principal } from './auth'
import { bootstrap } from './bootstrap'
import { server } from './api'
import { every, WorkerMonitor } from './monitor'
const role = process.argv[2]
if (!['api', 'worker', 'both'].includes(role)) throw Error('Choose api, worker or both.')
const monitor = role === 'api' ? undefined : new WorkerMonitor(process.env.WB_BACKLOG_SECONDS)
const opts = options()
if (opts.mode === 'cloud' && role === 'both') throw Error('Deploy the Cloud Run API and worker separately.')
await mkdir(opts.root, { recursive: true, mode: 0o700 })
const ctx = { ...opts, root: await realpath(opts.root), store: createStore(opts.config) }
const auth = policy(ctx)
if (role === 'both' && ctx.mode === 'local' && !ctx.authFile && !process.env.WB_EMPTY)
  await bootstrap(ctx, principal(auth, 'local'))
const api = server(ctx, role === 'worker')
const port = Number(process.env.PORT ?? (role === 'worker' ? 4381 : 4380))
api.listen(port, ctx.mode === 'local' ? '127.0.0.1' : '0.0.0.0', () =>
  console.info(JSON.stringify({ role, port, mode: ctx.mode })),
)
const controller = new AbortController()
const { signal } = controller
const background: Promise<void>[] = []
const shutdown = async () => {
  if (signal.aborted) return
  controller.abort()
  await Promise.allSettled([...background, new Promise<void>((done) => api.close(() => done()))])
  await ctx.store.close()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
if (monitor) {
  background.push(
    every(signal, 60_000, () => monitor.check(ctx.store)),
    every(signal, ctx.mode === 'local' ? 1000 : 10000, () =>
      monitor.observe('projector', () => ctx.store.project(100)),
    ),
  )
  if (!process.env.WB_PAUSE_WORKER)
    background.push(import('./coordinator').then((m) => m.coordinate(ctx, signal, monitor)))
}
