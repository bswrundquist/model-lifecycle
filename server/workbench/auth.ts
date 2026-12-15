import { readFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { createRemoteJWKSet, createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose'
import { z } from 'zod'
import type { Role, Settings, Dataset } from '../../src/corporate'
import { ensure, Problem, type Context } from './core'
const grant = z
  .strictObject({
    model: z.string(),
    environment: z.string(),
    subject: z.string().optional(),
    group: z.string().optional(),
    role: z.enum(['administrator', 'viewer', 'contributor', 'approver']),
  })
  .refine((g) => !!g.subject !== !!g.group)
const iapIssuer = 'https://cloud.google.com/iap'
const iapKeys = 'https://www.gstatic.com/iap/verify/public_key-jwk'
const schema = z.strictObject({
  issuer: z.string().min(1),
  audience: z.string().min(1),
  origin: z.string().url(),
  jwksUri: z.string().startsWith('https://').optional(),
  jwks: z.custom<JSONWebKeySet>((v) => !!v && typeof v === 'object' && 'keys' in v).optional(),
  grants: z.array(grant),
  subjects: z.record(z.string(), z.array(z.string())),
  desktopClients: z.record(z.string().regex(/^accounts\.google\.com:\d+$/),
    z.string().regex(/^accounts\.google\.com:\d+$/)).optional(),
  gitHosts: z.array(z.string()).default([]),
  resources: z.array(z.record(z.string(), z.string())).default([]),
  allowComments: z.boolean().default(false),
  eventProducers: z.array(z.string()).default([]),
  allowedTemplates: z.array(z.string().regex(/^[0-9a-f]{64}$/)).default([]),
  allowedImages: z.array(z.string()).default([]),
  secrets: z.record(z.string(), z.string()).default({}),
})
type Boundary = z.infer<typeof schema>
export type Principal = { id: string; roles: { model: string; environment: string; role: Role }[] }
export function policy(ctx: Context): Boundary {
  if (ctx.authFile) {
    const p = schema.parse(JSON.parse(readFileSync(ctx.authFile, 'utf8')))
    ensure(p.jwksUri || p.jwks, 'Missing verification keys', 503)
    ensure(ctx.mode === 'local' || p.origin.startsWith('https://'), 'Cloud requires an HTTPS origin', 503)
    if (p.issuer === iapIssuer) {
      ensure(
        p.jwksUri === iapKeys && !p.jwks &&
          /^\/projects\/[0-9]+\/locations\/[a-z0-9-]+\/services\/[a-z0-9-]+$/.test(p.audience),
        'IAP requires Google signing keys and the exact Cloud Run resource audience.', 503,
      )
    }
    return p
  }
  ensure(ctx.mode === 'local', 'Corporate identity boundary not configured', 503)
  return {
    issuer: 'local',
    origin: 'local',
    audience: 'local',
    subjects: { local: [] },
    grants: [{ subject: 'local', model: '*', environment: '*', role: 'administrator' }],
    gitHosts: ['github.com'],
    resources: [],
    allowComments: true,
    allowedImages: [],
    eventProducers: ['local'],
    allowedTemplates: [],
    secrets: {},
  }
}
export function principal(p: Boundary, id: string, claims?: string[]): Principal {
  const groups = Object.hasOwn(p.subjects, id) ? p.subjects[id] : undefined
  return {
    id,
    roles: groups
      ? p.grants
          .filter(
            (g) =>
              g.subject === id ||
              (g.group && groups.includes(g.group) && (!claims || claims.includes(g.group))),
          )
          .map(({ model, environment, role }) => ({ model, environment, role }))
      : [],
  }
}
const keysets = new Map<string, ReturnType<typeof createRemoteJWKSet>>()
export async function authenticate(ctx: Context, req: IncomingMessage) {
  const p = policy(ctx)
  const origin = req.headers.origin
  if (ctx.mode === 'local') {
    ensure(
      ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress || '') &&
        /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || ''),
      'Loopback only',
      403,
    )
  }
  if (origin)
    ensure(
      origin === (ctx.authFile ? p.origin : 'http://' + req.headers.host),
      'Cross-origin request denied',
      403,
    )
  // IAP can redirect a signed-in browser back to the app from accounts.google.com.
  // Allow that navigation only to the read-only shell, never API or artifact routes.
  const shell = req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate' &&
    ['/', '/workbench', '/workbench/'].includes(req.url?.split('?')[0] ?? '')
  ensure(shell || req.headers['sec-fetch-site'] !== 'cross-site', 'Cross-site request denied', 403)
  if (!ctx.authFile) return principal(p, 'local')
  return checkAssertion(p, req.headers[p.issuer === iapIssuer ? 'x-goog-iap-jwt-assertion' : 'x-workbench-assertion'],
    req.headers['x-workbench-desktop-user'])
}
export async function verifyAssertion(ctx: Context, token: unknown) {
  return checkAssertion(policy(ctx), token)
}
const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'))
async function checkAssertion(p: Boundary, token: unknown, desktopToken?: unknown) {
  const iap = p.issuer === iapIssuer
  try {
    if (typeof token !== 'string') throw Error()
    if (p.jwksUri && !keysets.has(p.jwksUri)) keysets.set(p.jwksUri, createRemoteJWKSet(new URL(p.jwksUri)))
    const { payload, protectedHeader } = await jwtVerify(
      token,
      p.jwksUri ? keysets.get(p.jwksUri)! : createLocalJWKSet(p.jwks!),
      {
        issuer: p.issuer,
        audience: p.audience,
        algorithms: iap ? ['ES256'] : ['RS256', 'ES256'],
        clockTolerance: iap ? 30 : 0,
        requiredClaims: ['sub', 'exp', 'iat'],
        maxTokenAge: '10m',
      },
    )
    if (iap && (!protectedHeader.kid || payload.aud !== p.audience || payload.exp! - payload.iat! > 660 ||
        payload.exp! <= payload.iat!)) throw Error()
    // Transport identities have no lifecycle roles. Require a second Google
    // signature and preserve the human subject for decisions and reauthorization.
    let id = payload.sub!
    if (iap && p.desktopClients && Object.hasOwn(p.desktopClients, id)) {
      if (typeof desktopToken !== 'string') throw Error()
      const user = await jwtVerify(desktopToken, googleKeys, {
        issuer: 'https://accounts.google.com', audience: '32555940559.apps.googleusercontent.com',
        algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'iat'], maxTokenAge: '1h',
      })
      if (user.payload.email_verified !== true || 'accounts.google.com:' + user.payload.sub !== p.desktopClients[id])
        throw Error()
      id = p.desktopClients[id]
    }
    const actor = principal(p, id, z.array(z.string()).parse(payload.groups ?? []))
    if (!actor.roles.length) throw Error()
    return actor
  } catch {
    throw new Problem('A valid gateway assertion and active access grant are required.', 401)
  }
}
export function can(a: Principal, model: string, environment: string, role: Role = 'viewer') {
  return a.roles.some(
    (g) =>
      (g.model === '*' || g.model === model) &&
      (g.environment === '*' || g.environment === environment) &&
      (role === 'viewer' || g.role === role || g.role === 'administrator'),
  )
}
export function requireRole(a: Principal, m: string, e: string, r: Role = 'viewer') {
  ensure(can(a, m, e, r), 'Permission denied for this model and environment.', 403)
}
export function checkBoundary(ctx: Context, s: Settings, d: Dataset, images: string[]) {
  if (ctx.mode === 'local') return
  const p = policy(ctx)
  const expected = {
    environment: d.environment,
    dataProject: d.dataProject,
    ...Object.fromEntries(
      [
        'project',
        'region',
        'runner',
        'evaluator',
        'submitter',
        'artifactProject',
        'configProject',
        'pipelineProject',
        'evaluationProject',
        'artifactRoot',
        'pipelineRoot',
        'configRoot',
        'evaluationRoot',
        'metadataStore',
      ].map((k) => [k, s[k as keyof Settings]]),
    ),
  }
  ensure(
    p.resources.some(
      (r) =>
        Object.entries(expected).every(([k, v]) => r[k] === v) &&
        r.dataRoot &&
        d.inputManifest.startsWith(r.dataRoot.replace(/\/$/, '') + '/') &&
        r.network === s.network &&
        r.encryptionKey === s.encryptionKey,
    ),
    'The deployment has not authorized these resource owners, input location and identities together.',
    403,
  )
  ensure(
    images.length > 0 && images.every((i) => p.allowedImages.includes(i)),
    'Only approved digest-pinned worker images can be submitted.',
    403,
  )
}
