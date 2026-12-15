import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { asset, json } from './http'
import { z } from 'zod'
import { CatalogQueryError } from '../catalog'
import { authenticate, requireRole } from './auth'
import { reviewConfig } from './config'
import { dashboard, state } from './dashboard'
import { discover } from './process'
import { bootstrap } from './bootstrap'
import { Problem, describe, ensure, uid, type Context } from './core'
async function route(ctx: Context, req: IncomingMessage, res: ServerResponse, workerOnly: boolean) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname
  if (path === '/healthz') return { status: 'ok' }
  if (path === '/readyz') {
    await ctx.store.get('quota', 'configuration')
    return { status: 'ready' }
  }
  ensure(!workerOnly, 'Worker does not accept commands.', 404)
  const actor = await authenticate(ctx, req)
  if (!path.startsWith('/api/wb/')) return asset(path, res)
  const action = path.substring('/api/wb/'.length)
  if (action === 'state' && req.method === 'GET')
    return dashboard(ctx, actor, url.searchParams.get('since') ?? undefined)
  if (action.startsWith('exports/') && req.method === 'GET') {
    const [, runId, type, ...extra] = action.split('/')
    ensure(runId && type && !extra.length, 'Use exports/{runId}/{type}.', 404)
    const file = await (await import('./exports')).runExport(ctx, actor, runId, type)
    res.setHeader('content-disposition', 'attachment; filename="' + file.filename + '"')
    return file.value
  }
  if (action === 'history' && req.method === 'GET') {
    const q = z
      .strictObject({
        model: z.string().optional(),
        environment: z.string().optional(),
        kind: z.string().optional(),
        id: z.string().optional(),
        cursor: z.string().max(1024).optional(),
        limit: z.coerce.number().int().positive().max(100).default(30),
        since: z.iso.datetime().optional(),
        until: z.iso.datetime().optional(),
      })
      .parse(Object.fromEntries(url.searchParams))
    requireRole(actor, q.model || '*', q.environment || '*')
    return ctx.store.history(q)
  }
  if (action.startsWith('artifact/') && ['GET', 'HEAD'].includes(req.method || '')) {
    const { artifact } = await import('./artifacts')
    return artifact(ctx, actor, url, req, res)
  }
  ensure(req.method === 'POST', 'Use POST.', 405)
  const body = await json(req)
  switch (action) {
    case 'bootstrap':
      await bootstrap(ctx, actor)
      return url.searchParams.get('ack') === '1' ? { ok: true } : state(ctx, actor)
    case 'check-metrics':
      return (await import('./metricInspection')).inspectMetrics(ctx, actor, body)
    case 'monthly-report':
      return (await import('./monthly')).inspectMonthly(ctx,actor,body)
    case 'source':
      return (await import('./source')).inspectSource(ctx, actor, body)
    case 'discover':
      requireRole(actor, '*', '*', 'administrator')
      return discover(ctx, body)
    case 'preview':
      return reviewConfig(ctx, actor, body.config)
    case 'import':
      ensure(typeof body.hash === 'string', 'Preview changes before applying.')
      await reviewConfig(ctx, actor, body.config, body.hash)
      return url.searchParams.get('ack') === '1' ? { ok: true } : state(ctx, actor)
    case 'preflight':
      return (await import('./preflight')).preflight(ctx, actor, body)
    case 'export':
      return (await import('./exports')).authorizeExport(ctx, actor, body)
    case 'observations':
      return (await import('./events')).notify(ctx, actor, body)
    case 'command':
      return (await import('./commands')).command(ctx, actor, body)
    case 'verify':
      return (await import('./commands')).verify(ctx, actor, body)
    default:
      throw new Problem('Unknown API operation.', 404)
  }
}
export function server(ctx: Context, workerOnly = false) {
  return createServer(async (req, res) => {
    const correlation = uid()
    res.setHeader('x-request-id', correlation)
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('referrer-policy', 'no-referrer')
    res.setHeader('cache-control', 'private, no-store')
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cross-origin-resource-policy', 'same-origin')
    try {
      const result = await route(ctx, req, res, workerOnly)
      if (!res.writableEnded) res.end(JSON.stringify(result))
    } catch (e) {
      if (res.headersSent) {
        res.destroy()
        return
      }
      res.statusCode = e instanceof Problem ? e.status : e instanceof z.ZodError || e instanceof CatalogQueryError ? 400 : 500
      if (res.statusCode >= 500)
        console.error(JSON.stringify({ correlation, status: res.statusCode, error: describe(e) }))
      const error =
        e instanceof z.ZodError
          ? e.issues
              .slice(0, 5)
              .map((i) => i.path.join('.') + ' ' + i.message)
              .join(' · ')
          : e instanceof Problem || e instanceof CatalogQueryError
            ? e.message
            : 'Operation failed. Check operator logs using ' + correlation
      res.end(JSON.stringify({ error, correlation }))
    }
  })
}
