import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Artifact, Run } from '../../src/corporate'
import sanitize from 'sanitize-html'
import { access, google } from './google'
import { requireRole, type Principal } from './auth'
import { Problem, digest, ensure, scope, uid, now, type Context } from './core'
const MAX = 25 * 1024 * 1024
export const cardCsp =
  "default-src 'none'; sandbox; script-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; form-action 'none'; base-uri 'none'; object-src 'none'; connect-src 'none'"
export function staticCard(raw: Buffer) {
  const body = sanitize(raw.toString('utf8'), {
    nonTextTags: ['script', 'style', 'textarea', 'option', 'title', 'noscript'],
    allowedTags: [
      ...sanitize.defaults.allowedTags,
      'img',
      'figure',
      'figcaption',
      'details',
      'summary',
      'section',
      'article',
      'main',
      'mark',
      'sub',
      'sup',
    ],
    allowedAttributes: {
      img: ['src', 'alt', 'width', 'height'],
      th: ['colspan', 'rowspan'],
      td: ['colspan', 'rowspan'],
    },
    allowedSchemes: [],
    allowedSchemesByTag: { img: ['data'] },
    allowProtocolRelative: false,
    exclusiveFilter: (frame) =>
      (frame.tag === 'a' && frame.text.trim() === '¶') ||
      (frame.tag === 'img' && !/^data:image\/(png|jpeg|webp|gif);base64,/i.test(frame.attribs.src ?? '')),
  })
  return (
    '<!doctype html><meta charset="utf-8"><title>Verified model card</title><style>body{font:16px/1.6 system-ui;color:#1c3346;margin:auto;padding:24px;max-width:1120px;overflow-wrap:anywhere}h1,h2,h3{line-height:1.25}img{max-width:100%;height:auto}table{display:block;overflow:auto;border-collapse:collapse}td,th{padding:6px;border:1px solid #d5dbe1}pre{overflow:auto}tr:nth-child(even){background:#eff4f7}</style>' +
    body
  )
}
export async function readPin(ctx: Context, r: Run, a: Artifact) {
  ensure(
    a.size > 0 && a.size <= MAX,
    'Registered object exceeds the 25 MiB viewer limit. Use its authorized environment location.',
    413,
  )
  ensure(
    a.uri.startsWith(r.resolved.archiveUri + '/') && !a.uri.includes('/../'),
    'Artifact outside the accepted archive.',
    403,
  )
  let bytes: Buffer
  if (ctx.mode === 'local') {
    try {
      ensure(
        (await realpath(a.uri)) === a.uri && a.uri.startsWith(ctx.root + '/'),
        'Artifact path changed.',
        409,
      )
      ensure((await stat(a.uri)).size === a.size, 'Artifact size changed.', 409)
      bytes = await readFile(a.uri)
    } catch (e) {
      if (e instanceof Problem) throw e
      throw (e as NodeJS.ErrnoException).code === 'EACCES'
        ? new Problem('Access denied.', 403)
        : new Problem('Registered artifact missing.', 404)
    }
  } else {
    const token = await access(ctx, r.resolved.settings.evaluator)
    ensure(token && /^\d+$/.test(a.generation), 'Missing pinned GCS generation.', 409)
    const url = new URL(a.uri)
    ensure(url.protocol === 'gs:' && !url.search, 'Unregistered storage transport.', 403)
    const res = await google(
      token,
      'https://storage.googleapis.com/storage/v1/b/' +
        url.host +
        '/o/' +
        encodeURIComponent(url.pathname.substring(1)) +
        '?alt=media&generation=' +
        a.generation +
        '&ifGenerationMatch=' +
        a.generation,
    )
    ensure(res.status !== 403, 'Evaluator access denied.', 403)
    ensure(res.status !== 404, 'Pinned artifact generation is missing.', 404)
    ensure(
      res.ok &&
        res.headers.get('x-goog-generation') === a.generation &&
        Number(res.headers.get('content-length')) === a.size,
      'Artifact generation or size changed.',
      409,
    )
    bytes = Buffer.from(await res.arrayBuffer())
  }
  const sha = createHash('sha256').update(bytes).digest('hex')
  ensure(
    sha === a.sha256 && bytes.length === a.size && (ctx.mode === 'cloud' || a.generation === sha),
    'Artifact digest or generation changed.',
    409,
  )
  if (a.kind === 'card')
    ensure(
      a.contentType === 'text/html' &&
        /<html[\s>]/i.test(bytes.toString('utf8', 0, 4096)) &&
        /<\/html>/i.test(bytes.toString('utf8', Math.max(0, bytes.length - 4096))),
      'Malformed HTML model card.',
      422,
    )
  return bytes
}
export async function checkArtifact(ctx: Context, actor: Principal, r: Run, a: Artifact, action: string) {
  requireRole(actor, r.model, r.environment)
  let bytes: Buffer | undefined, failure: Problem | undefined
  try {
    bytes = await readPin(ctx, r, a)
  } catch (e) {
    failure = e instanceof Problem ? e : new Problem('Artifact transport unavailable.', 503)
  }
  const status = failure?.status ?? 200
  const card: Run['card'] =
    status === 200
      ? 'verified'
      : status === 404
        ? 'missing'
        : status === 403
          ? 'denied'
          : status === 413
            ? 'oversized'
            : status === 422
              ? 'malformed'
              : 'altered'
  await ctx.store.transaction(async (tx) => {
    const current = await tx.get<Run>('run', r.id)
    const meta = { ...scope(r), actor: actor.id, action }
    if (
      current &&
      status !== 503 &&
      current.card !== card &&
      a.kind === 'card' &&
      digest(current.repair ?? current.receipt?.card ?? null) === digest(a)
    ) {
      current.card = card
      tx.put('run', r.id, current, meta)
    }
    tx.put('audit', uid(), { runId: r.id, path: a.path, generation: a.generation, at: now(), status }, meta)
  })
  if (failure) throw failure
  return bytes!
}
export async function artifact(
  ctx: Context,
  a: Principal,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
) {
  const match = /^\/api\/wb\/artifact\/([a-z0-9-]+)\/(\d+)$/.exec(url.pathname)
  ensure(match, 'Choose a registered run and object index.', 404)
  const run = await ctx.store.get<Run>('run', match[1])
  ensure(run?.receipt, 'Run archive missing.', 404)
  requireRole(a, run.model, run.environment)
  const pin = [...run.receipt.artifacts, ...(run.priorRepairs ?? []), run.repair][Number(match[2])]
  ensure(pin, 'Unknown artifact.', 404)
  const download = url.searchParams.get('download') === '1'
  if (pin.kind !== 'card') {
    ensure(download, 'Preview is available for verified HTML cards only.', 403)
    requireRole(a, run.model, run.environment, 'administrator')
  }
  const bytes = await checkArtifact(ctx, a, run, pin, download ? 'download' : 'view')
  res.setHeader('content-security-policy', cardCsp)
  res.setHeader('x-frame-options', 'SAMEORIGIN')
  res.setHeader('content-type', download ? 'application/octet-stream' : 'text/html; charset=utf-8')
  if (download)
    res.setHeader(
      'content-disposition',
      'attachment; filename="' +
        [run.model, run.environment, run.id, pin.path.replace(/[^\w.-]/g, '-')].join('-') +
        '"',
    )
  res.end(req.method === 'HEAD' ? undefined : download ? bytes : staticCard(bytes))
}
