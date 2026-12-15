import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { decodeJwt } from 'jose'
import { dashboardPort, desktop, origin } from '../server/workbench/desktop'
import { appRoot, ensure, Problem } from '../server/workbench/core'

const exec = promisify(execFile)
async function gcloud(...args: string[]) {
  const { stdout } = await exec('gcloud', [...args, '--quiet'], { timeout: 20_000 })
  return stdout.trim()
}

async function desktopConfig() {
  const path = 'infra/workbench/desktop.json'
  let config
  try {
    config = JSON.parse(await readFile(join(appRoot, path), 'utf8'))
  } catch {
    throw new Problem('Ask the workbench administrator for your personal desktop.json. Save it as ' + path + ' and run npm start again.')
  }
  ensure(
    config && Object.keys(config).sort().join(',') === 'audience,client' &&
      typeof config.client === 'string' && typeof config.audience === 'string' &&
      /^lifecycle-desktop-[a-z0-9-]{1,12}$/.test(config.client) &&
      /^80370555658-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(config.audience),
    'Invalid desktop.json. Use only the client and audience assigned by your workbench administrator.',
  )
  return config as { client: string; audience: string }
}

export async function connectDesktop(port = dashboardPort) {
  ensure(!process.env.K_SERVICE && process.env.WB_MODE !== 'local', 'Use npm start without WB_MODE=local.')
  const config = await desktopConfig()
  const account = await gcloud('config', 'get-value', 'account').catch(() => {
    throw new Problem('Install the Google Cloud CLI, run gcloud auth login and restart the dashboard.')
  })
  ensure(account.includes('@'), 'Run gcloud auth login before starting the dashboard.')
  const service = config.client + '@foundation-main-42jk.iam.gserviceaccount.com'
  async function refresh() {
    try {
      const [access, user] = await Promise.all(
        ['access', 'identity'].map((kind) =>
          gcloud('auth', 'print-' + kind + '-token', '--account=' + account),
        ),
      )
      const response = await fetch(
        'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' + service + ':generateIdToken',
        {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(15_000),
          headers: { authorization: 'Bearer ' + access, 'content-type': 'application/json' },
          body: JSON.stringify({ audience: config.audience, includeEmail: true }),
        },
      )
      if (!response.ok) throw Error()
      const client: string = (await response.json()).token
      // Expiry is a cache hint. IAP and the API verify the two signatures.
      const expiry = 1000 * Math.min(decodeJwt(client).exp!, decodeJwt(user).exp!)
      return { client, user, expiry }
    } catch {
      throw new Problem('Check gcloud auth login and permission to obtain an ID token for ' + service, 401)
    }
  }
  let cached = await refresh()
  let pending: Promise<typeof cached> | undefined
  const { server, launch } = desktop(async () => {
    if (cached.expiry < Date.now() + 60_000) {
      pending ??= refresh().finally(() => {
        pending = undefined
      })
      cached = await pending
    }
    return cached
  }, fetch, port)
  return { server, launch }
}

if (process.argv[1] === import.meta.filename)
  connectDesktop()
    .then(({ server, launch }) => {
      server.once('error', () => {
        console.error('Cannot open port 4380. Check the existing dashboard process.')
        process.exitCode = 1
      })
      server.listen(dashboardPort, '127.0.0.1', () => {
        console.log('Local dashboard ' + origin + '/ · Cloud backend in foundation-main-42jk')
        if (process.platform === 'darwin') {
          execFile('/usr/bin/open', [launch], (error) => {
            if (error)
              console.error(
                'Could not open the default browser. Restart npm start in your Mac login session.',
              )
          })
        } else console.log('Private one-time browser link (valid for two minutes) ' + launch)
      })
    })
    .catch((e) => {
      console.error(
        e instanceof Problem
          ? e.message
          : 'Check the Google Cloud CLI and infra/workbench/desktop.json. See the desktop setup guide.',
      )
      process.exitCode = 1
    })
