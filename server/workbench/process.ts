import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm, writeFile, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import { appRoot, ensure, Problem, type Context } from './core'
import { policy } from './auth'
import type { Discovery, Json, Pipeline } from '../../src/corporate'
const exec = promisify(execFile)
export const reference = 'https://github.com/bswrundquist/vertex-ai-pipelines'
export const gitSchema = z.strictObject({
  repository: z.string().regex(/^https:\/\/[a-zA-Z0-9.-]+\/[\w./-]+$/),
  ref: z
    .string()
    .regex(/^[a-zA-Z0-9][\w./-]{0,160}$/)
    .optional(),
  secretRef: z.string().max(200).optional(),
})
export async function discover(ctx: Context, source: unknown): Promise<Discovery> {
  const { repository, ref = 'HEAD', secretRef } = gitSchema.parse(source)
  const p = policy(ctx)
  const local = repository === reference && ctx.mode === 'local' && ref === 'HEAD'
  ensure(
    local || p.gitHosts.includes(new URL(repository).hostname),
    'Ask an administrator to enable this Git host.',
    403,
  )
  const folder = await mkdtemp(join(tmpdir(), 'wb-source-'))
  try {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: folder,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: 'https',
    }
    if (secretRef) {
      ensure(Object.hasOwn(p.secrets, secretRef), 'Git secret reference is not registered.')
      const file = p.secrets[secretRef]
      const cred = z
        .strictObject({ repository: z.literal(repository), username: z.string(), password: z.string() })
        .parse(JSON.parse(await readFile(file, 'utf8')))
      env.GIT_ASKPASS = join(folder, 'ask')
      await writeFile(
        env.GIT_ASKPASS,
        '#!/bin/sh\ncase "$1" in *sername*) echo "$GIT_USER";; *) echo "$GIT_PASSWORD";; esac\n',
        { mode: 0o700 },
      )
      env.GIT_USER = cred.username
      env.GIT_PASSWORD = cred.password
    }
    const git = async (...args: string[]) =>
      (
        await exec(
          'git',
          [
            '-c',
            'http.followRedirects=false',
            ...(local ? ['-c', 'safe.directory=' + ctx.healthpipe] : []),
            ...args,
          ],
          { cwd: local ? ctx.healthpipe : folder, timeout: 30000, env, maxBuffer: 2e6 },
        )
      ).stdout.trim()
    if (!local) {
      await git('init', '--bare', '--quiet')
      await git('fetch', '--quiet', '--depth=1', '--filter=blob:none', '--no-tags', repository, ref)
    }
    const commit = await git('rev-parse', local ? 'HEAD' : 'FETCH_HEAD^{commit}')
    const files = await git('ls-tree', '-r', '--name-only', commit, 'pipelines')
    const entries = [
      ...new Set(
        files
          .split('\n')
          .flatMap((f) => /^pipelines\/([a-z][\w-]*)\/(pipeline.py|config.yaml)$/.exec(f)?.[1] ?? []),
      ),
    ]
    ensure(entries.length, 'No pipelines/<entry>/pipeline.py or config.yaml at this revision.')
    return { commit, entries }
  } catch (e) {
    if (e instanceof Problem) throw e
    throw new Problem(
      'Could not read the requested Git revision. Check the host, ref and repository-specific credential reference.',
    )
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}
export async function workerRoot(ctx: Context, p?: Pipeline) {
  if (p?.adapter === 'legacy-v1') return resolve(appRoot, 'workbench')
  if (!p) return ctx.healthpipe
  const roots: Record<string, string> = JSON.parse(process.env.WB_RUNTIMES || '{}')
  const key = p.repository + '@' + p.commit
  ensure(
    Object.hasOwn(roots, key) || p.repository === reference,
    'Discovery succeeded but this revision needs a qualified, isolated worker checkout in WB_RUNTIMES.',
  )
  return realpath(Object.hasOwn(roots, key) ? roots[key] : ctx.healthpipe)
}
export async function invoke<T = Json>(
  ctx: Context,
  action: string,
  body: object,
  pipeline?: Pipeline,
  token?: string,
): Promise<T> {
  const checkout = await workerRoot(ctx, pipeline)
  const script = resolve(
    appRoot,
    pipeline?.adapter === 'legacy-v1' ? 'workbench/legacy.py' : 'workbench/runtime/worker.py',
  )
  const python = join(checkout, '.venv/bin/python')
  return new Promise((accept, reject) => {
    const child = spawn(python, [script, action, '-'], {
      cwd: checkout,
      timeout: 180000,
      env: workerEnv(checkout, token),
    })
    const out: Buffer[] = []
    let length = 0
    child.stdout.on('data', (b) => {
      length += b.length
      if (length > 8e6) child.kill()
      else out.push(b)
    })
    child.stderr.on('data', () => {})
    child.once('error', () =>
      reject(
        new Problem(
          'Python worker missing. Sync the pinned Healthpipe checkout with uv sync --locked --python 3.12.',
          503,
        ),
      ),
    )
    child.once('close', (code) => {
      try {
        const result = JSON.parse(Buffer.concat(out).toString())
        if (code === 0 && result.ok) accept(result)
        else reject(new Problem(result.error || 'Worker rejected this request.'))
      } catch {
        reject(
          new Problem(
            'No verified response from ' + action + ' worker. Check its deadline and runtime.',
            503,
          ),
        )
      }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify({ ...body, root: ctx.root }))
  })
}
export function workerEnv(checkout: string, token?: string) {
  return {
    PATH: join(checkout, '.venv/bin') + ':' + process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    LANG: 'en_US.UTF-8',
    HEALTHPIPE_ROOT: checkout,
    PYTHONDONTWRITEBYTECODE: '1',
    ...(token ? { WB_ACCESS_TOKEN: token } : {}),
  }
}
