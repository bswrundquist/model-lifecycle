import { validateTemplate } from './qualification'
import { z } from 'zod'
import type { IncomingMessage } from 'node:http'
import type { Connect, Plugin } from 'vite'
import { explorationSchema } from '../src/domain/explorations'
import {
  experiments,
  finishExploration,
  startExploration,
  stopExploration,
  tickExplorations,
} from './explorations'
import { registerTemplate, setDefault, PipelineError } from './pipelines'
import { database, localRequest } from './workspace'

async function jsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const part of req) {
    const chunk = Buffer.from(part)
    length += chunk.length
    if (length > 32768) throw new PipelineError('Request exceeds 32 KiB.', 413)
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
const defaultSchema = z.strictObject({
  project: z.string(),
  version: z.string().nullable(),
  revision: z.number().int().nonnegative(),
})
const finishSchema = z.strictObject({
  id: z.string().uuid(),
  selection: z
    .strictObject({
      trial: z.string(),
      reason: z.string().trim().max(1000),
      partial: z.boolean(),
    })
    .optional(),
})
export function pipelinePlugin(): Plugin {
  const tick = () => {
    void tickExplorations().catch((e) =>
      console.error('Exploration reconciliation failed.', e.message),
    )
  }
  const handler: Connect.NextHandleFunction = async (req, res, next) => {
    const url = new URL(req.url || '/', 'http://localhost')
    if (!url.pathname.startsWith('/api/pipelines/')) return next()
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    try {
      if (!localRequest(req)) throw new PipelineError('Open the local workspace.', 403)
      const path = url.pathname.slice('/api/pipelines/'.length)
      let result: unknown
      if (path === 'history' && req.method === 'GET') {
        const row = database()
          .prepare('SELECT body FROM verified WHERE identity=?')
          .get('historical-recipe:' + url.searchParams.get('run'))
        result = row ? JSON.parse(String(row.body)) : null
      } else if (path === 'experiments' && req.method === 'GET')
        result = experiments(url.searchParams.get('project') ?? '')
      else if (req.method !== 'POST') throw new PipelineError('Unsupported method.', 405)
      else if (path === 'register') result = registerTemplate(await jsonBody(req))
      else if (path === 'validate') {
        const selection = z
          .strictObject({ project: z.string(), version: z.string() })
          .parse(await jsonBody(req))
        result = { parameters: await validateTemplate(selection.version, selection.project) }
      } else if (path === 'default') {
        const data = defaultSchema.parse(await jsonBody(req))
        setDefault(data.project, data.version, data.revision)
        result = { saved: true }
      } else if (path === 'explore') {
        result = startExploration(explorationSchema.parse(await jsonBody(req)))
        tick()
      } else if (path === 'stop') {
        const { id } = z.strictObject({ id: z.string().uuid() }).parse(await jsonBody(req))
        const exploration = stopExploration(id)
        result = exploration
        if (exploration.state === 'running') tick()
      } else if (path === 'finish') {
        const data = finishSchema.parse(await jsonBody(req))
        result = finishExploration(data.id, data.selection)
      } else throw new PipelineError('Unknown pipeline action.', 404)
      res.end(JSON.stringify(result))
    } catch (error) {
      res.statusCode = error instanceof PipelineError ? error.status : 400
      res.end(
        JSON.stringify({
          error: error instanceof Error ? error.message : 'Pipeline request failed.',
        }),
      )
    }
  }
  const start = (server: {
    middlewares: Connect.Server
    httpServer: { once: (event: 'close', fn: () => void) => unknown } | null
  }) => {
    server.middlewares.use(handler)
    const timer = setInterval(tick, 15000)
    timer.unref()
    server.httpServer?.once('close', () => clearInterval(timer))
  }
  return { name: 'training-pipelines', configureServer: start, configurePreviewServer: start }
}
