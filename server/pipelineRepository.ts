import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { localRequest } from './workspace'
import type { Connect, Plugin } from 'vite'

const git = promisify(execFile)
const repository = process.env.ML_PIPELINE_REPOSITORY || 'https://github.com/bswrundquist/vertex-ai-pipelines'

export async function discoverPipelineDefinitions(source = repository) {
  if (source === process.env.ML_PIPELINE_REPOSITORY && !/^https:\/\/[a-zA-Z0-9.-]+\/[\w./-]+$/.test(source))
    throw Error('Use an HTTPS Git repository without embedded credentials.')
  const cwd = await mkdtemp(join(tmpdir(), 'vertex-pipeline-catalog-'))
  const options = { cwd, timeout: 30000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }
  try {
    await git('git', ['clone', '--bare', '--depth=1', '--filter=blob:none', source, '.'], options)
    const revision = (await git('git', ['rev-parse', 'HEAD'], options)).stdout.trim()
    const { stdout } = await git('git', ['ls-tree', '-r', '--name-only', revision, 'pipelines'], options)
    const ids = new Set<string>()
    for (const path of stdout.split('\n')) {
      const id = /^pipelines\/([\w-]+)\/(?:pipeline\.py|config\.yaml)$/.exec(path)?.[1]
      if (id) ids.add(id)
    }
    const entries = [...ids].map(id => ({ id, url: source + '/tree/' + revision + '/pipelines/' + id }))
    return { revision, entries }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

export function pipelineRepositoryPlugin(): Plugin {
  let pending: ReturnType<typeof discoverPipelineDefinitions> | undefined
  let expires = 0
  const handler: Connect.NextHandleFunction = async (req, res, next) => {
    if (req.url !== '/api/pipeline-repository') return next()
    if (!localRequest(req) || req.method !== 'GET') { res.writeHead(403).end(); return }
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    try {
      if (!pending || Date.now() >= expires) {
        expires = Date.now() + 300000
        pending = discoverPipelineDefinitions()
      }
      res.end(JSON.stringify(await pending))
    } catch {
      pending = undefined
      res.statusCode = 503
      res.end(JSON.stringify({ error: 'Could not read the Vertex AI pipelines repository. Check Git access on the workspace server.' }))
    }
  }
  return { name: 'vertex-pipeline-repository',
    configureServer(server) { server.middlewares.use(handler) },
    configurePreviewServer(server) { server.middlewares.use(handler) },
  }
}
