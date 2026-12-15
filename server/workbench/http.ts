import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join, extname } from 'node:path'
import { Problem, appRoot, ensure } from './core'

export async function json(req: IncomingMessage) {
  ensure(req.headers['content-type']?.split(';')[0] === 'application/json', 'Use application/json.', 415)
  let total = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    total += chunk.length
    ensure(total <= 2_000_000, 'Request too large.', 413)
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw new Problem('Malformed request JSON.')
  }
}
export async function asset(path: string, res: ServerResponse) {
  const file = ['/', '/workbench', '/workbench/'].includes(path) ? '/workbench/index.html' : path
  ensure(
    file === '/workbench/index.html' ||
      file === '/mark.svg' ||
      /^\/contracts\/workbench\/[a-z-]+-v1\.schema\.json$/.test(file) ||
      /^\/assets\/[\w.-]+\.(css|js|woff2|woff|svg)$/.test(file),
    'Page not found.',
    404,
  )
  const data = await readFile(join(appRoot, 'dist', file)).catch(() => null)
  ensure(data, 'Run npm run build to generate the web client.', 404)
  const types: Record<string, string> = {
    '.json': 'application/schema+json',
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.svg': 'image/svg+xml',
  }
  res.setHeader('content-type', types[extname(file)])
  res.setHeader(
    'content-security-policy',
    "default-src 'self'; object-src 'none'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; img-src 'self' data:",
  )
  res.end(data)
}
