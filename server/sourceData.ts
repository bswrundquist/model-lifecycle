import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { lstat, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Connect, Plugin } from 'vite'

const exec = promisify(execFile)
const prefix = '/api/source-data'

// Monitoring reads every month of an environment. Reuse a report until a partition is added or rewritten.
const monitoringCache = new Map<string, { fingerprint: string; report: Promise<string> }>()

async function feedFingerprint(root: string, env: string): Promise<string> {
  const base = join(root, 'data/monthly_encounters')
  // The script's own thresholds are part of the report.
  const parts = [String((await stat(join(root, 'data/feed_monitoring.py'))).mtimeMs)]
  for (const month of (await readdir(base)).filter(name => name.startsWith('month=')).sort()) {
    const folder = join(base, month, env)
    const files = await readdir(folder).catch(() => [] as string[])
    for (const file of files.sort()) {
      const info = await stat(join(folder, file))
      parts.push(month + '/' + file + ':' + info.size + ':' + info.mtimeMs)
    }
  }
  return parts.join('|')
}

async function monitoringReport(root: string, env: string, reference: string | null): Promise<string> {
  const key = env + ':' + (reference ?? '')
  const fingerprint = await feedFingerprint(root, env)
  const cached = monitoringCache.get(key)
  if (cached?.fingerprint === fingerprint) return cached.report
  const args = ['run', 'data/feed_monitoring.py', env, '--json']
  if (reference) args.push('--reference', reference)
  const report = exec('uv', args, { cwd: root, timeout: 60000, maxBuffer: 8 * 1024 * 1024 }).then(({ stdout }) => stdout)
  monitoringCache.set(key, { fingerprint, report })
  // A failed run is not cached, so the next request retries.
  report.catch(() => { if (monitoringCache.get(key)?.report === report) monitoringCache.delete(key) })
  return report
}

function sourceHandler(root: string): Connect.NextHandleFunction {
  return async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== prefix && !url.pathname.startsWith(prefix + '/')) return next()
    const fail = (status: number, error: string) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ error }))
    }
    if (req.method !== 'GET') return fail(405, 'Use GET to read source data.')
    const env = url.searchParams.get('environment') ?? 'dev'
    const month = url.searchParams.get('month')
    if (!['dev', 'qa', 'prod'].includes(env) || (month !== null && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)))
      return fail(400, 'Choose a valid environment and month.')
    const file = url.pathname.slice(prefix.length + 1)
    try {
      res.setHeader('Cache-Control', 'no-store')
      if (file === 'monitoring') {
        const reference = url.searchParams.get('reference')
        if (reference !== null && !/^\d{4}-(0[1-9]|1[0-2])$/.test(reference))
          return fail(400, 'Choose a valid reference month.')
        try {
          const report = await monitoringReport(root, env, reference)
          res.setHeader('Content-Type', 'application/json')
          res.end(report)
        } catch (error) {
          if ((error as { code?: unknown }).code === 3)
            return fail(404, reference ? 'No monthly feeds for that reference month.' : 'No complete monthly feeds in this environment.')
          fail(503, 'Could not compute feed monitoring. Check that uv and the local data files are available.')
        }
        return
      }
      if (file) {
        if (!/^[\w-]+\.parquet$/.test(file)) return fail(404, 'Unknown source file.')
        if (!month) return fail(400, 'Choose a month for the download.')
        const path = join(root, 'data/monthly_encounters', 'month=' + month, env, file)
        const stat = await lstat(path)
        if (!stat.isFile()) return fail(404, 'Source file unavailable.')
        res.setHeader('Content-Type', 'application/vnd.apache.parquet')
        res.setHeader('Content-Disposition', `attachment; filename="${env}-${month}-${file}"`)
        res.setHeader('Content-Length', stat.size)
        const stream = createReadStream(path)
        res.on('close', () => stream.destroy())
        stream.on('error', () => res.destroy())
        stream.pipe(res)
        return
      }
      const args = ['run', 'data/source_data.py', env]
      if (month) args.push('--month', month)
      const { stdout } = await exec('uv', args, { cwd: root, timeout: 30000 })
      res.setHeader('Content-Type', 'application/json')
      res.end(stdout)
    } catch (error) {
      const code = (error as { code?: string | number }).code
      if (code === 3 || (file && code === 'ENOENT')) return fail(404, 'Source unavailable for this month.')
      fail(503, 'Could not read the source catalog. Check that uv and the local data files are available.')
    }
  }
}

export function sourceDataPlugin(): Plugin {
  return {
    name: 'local-source-data',
    configureServer(server) { server.middlewares.use(sourceHandler(server.config.root)) },
    configurePreviewServer(server) { server.middlewares.use(sourceHandler(server.config.root)) },
  }
}
