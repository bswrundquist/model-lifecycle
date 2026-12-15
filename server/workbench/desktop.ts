// Loopback dashboard only. Never import a catalog, coordinator or training runtime.
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import type { ReadableStream } from 'node:stream/web'
import { asset, json } from './http'
import { ensure, Problem } from './core'

export const cloud = 'https://lifecycle-api-80370555658.us-central1.run.app'
export const dashboardPort = 4380
export function loopback(port: number): string {
  ensure(Number.isInteger(port) && port >= 1024 && port <= 65535, 'Use an unprivileged dashboard port.')
  return 'http://127.0.0.1:' + port
}
export const origin = loopback(dashboardPort)
type Credentials = { client: string; user: string }
const secret = () => randomBytes(32).toString('base64url')
const read = /^\/api\/wb\/(state|history|exports\/[a-z0-9-]+\/[a-zA-Z0-9-]+)$/
const artifact = /^\/api\/wb\/artifact\/[a-z0-9-]+\/\d+$/
const write = /^\/api\/wb\/(source|monthly-report|check-metrics|discover|preview|import|preflight|export|command|verify)$/

export function desktop(credentials: () => Promise<Credentials>, transport = fetch, port = dashboardPort) {
  // A separate loopback listener lets browser checks run without interrupting the user's session.
  const origin = loopback(port)
  const session = secret()
  let code = secret()
  const expires = Date.now() + 120_000
  const server = createServer(async (req, res) => {
    res.setHeader('cache-control', 'private, no-store')
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('referrer-policy', 'no-referrer')
    res.setHeader('cross-origin-resource-policy', 'same-origin')
    res.setHeader('content-type', 'application/json')
    try {
      const method = req.method
      const raw = req.url ?? ''
      ensure(
        'http://' + req.headers.host === origin &&
          raw.startsWith('/') &&
          !raw.startsWith('//') &&
          !/[\\#]/.test(raw),
        'Invalid local address.',
        403,
      )
      const url = new URL(raw, origin)
      const path = url.pathname
      ensure(url.origin === origin && path === raw.split('?')[0], 'Invalid path.', 400)
      if (!path.startsWith('/api/')) {
        ensure(method === 'GET' || method === 'HEAD', 'Use GET.', 405)
        if (path === '/source-data/' || path === '/source-data') {
          res.writeHead(302, {location: '/#/workbench/source'})
          return res.end()
        }
        return await asset(path, res)
      }
      ensure(
        (!req.headers.origin || req.headers.origin === origin) &&
          (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin') &&
          (method !== 'POST' || req.headers.origin === origin),
        'Cross-origin request denied.',
        403,
      )
      if (method === 'POST' && path === '/api/connect') {
        const input = await json(req)
        ensure(
          code && Date.now() < expires && input?.code === code,
          'Open the link from npm start again.',
          401,
        )
        code = ''
        res.setHeader('set-cookie', 'wb_session=' + session + '; HttpOnly; SameSite=Strict; Path=/api/wb/')
        res.end('{}')
        return
      }
      ensure(
        req.headers.cookie?.split(/; */).includes('wb_session=' + session),
        'Open the browser window launched by npm start. Restart the local app if your browser session expired.',
        401,
      )
      ensure(
        (method === 'GET' && read.test(path)) ||
          ((method === 'HEAD' || method === 'GET') && artifact.test(path)) ||
          (method === 'POST' && write.test(path)),
        'Unsupported workbench action.',
        404,
      )
      const body = method === 'POST' ? JSON.stringify(await json(req)) : undefined
      const auth = await credentials()
      const response = await transport(cloud + path + url.search, {
        method,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(180_000),
        headers: {
          authorization: 'Bearer ' + auth.client,
          'x-workbench-desktop-user': auth.user,
          accept: 'application/json',
          'content-type': 'application/json',
        },
      })
      const type = response.headers.get('content-type') ?? ''
      const card = artifact.test(path) && response.ok && response.headers.has('content-security-policy')
      if (
        !(type.startsWith('application/json') || card) ||
        (response.status >= 300 && response.status < 400)
      ) {
        await response.body?.cancel()
        throw new Problem(
          'Cloud access failed. Check gcloud auth login and the desktop client’s IAP access.',
          response.status === 403 ? 403 : response.status < 500 ? 401 : 502,
        )
      }
      res.statusCode = response.status
      for (const key of [
        'content-type',
        'content-disposition',
        'content-security-policy',
        'x-frame-options',
        'x-request-id',
      ]) {
        const value = response.headers.get(key)
        if (value) res.setHeader(key, value)
      }
      if (!response.body) return res.end()
      await pipeline(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), res)
    } catch (e) {
      if (res.headersSent) return res.destroy()
      res.statusCode = e instanceof Problem ? e.status : 502
      res.end(
        JSON.stringify({
          error:
            e instanceof Problem ? e.message : 'GCP connection failed. Check your connection and refresh.',
        }),
      )
    }
  })
  return { server, launch: origin + '/#connect=' + code }
}
