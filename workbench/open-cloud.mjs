// A browser launcher only. No Node listener, proxy, worker or training subprocess.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const deployment = JSON.parse(readFileSync(new URL('../infra/workbench/central.tfvars.json', import.meta.url)))
const { project, region } = deployment.application
const service = deployment.name + '-api'
function gcloud(...args) {
  return execFileSync('gcloud', [...args, '--quiet', '--project', project], { encoding: 'utf8', timeout: 30000 }).trim()
}

try {
  if (process.env.WB_MODE === 'local') throw Error('This command opens the GCP workbench only.')
  let address = process.env.WB_URL
  if (!address) {
    const billing = gcloud('billing', 'projects', 'describe', project, '--format=value(billingEnabled)')
    if (billing.toLowerCase() !== 'true') throw Error('Billing is disabled for ' + project + '. See infra/workbench/CENTRAL.md.')
    const status = JSON.parse(gcloud('run', 'services', 'describe', service, '--region', region, '--format=json(status)')).status
    if (!status?.conditions?.some(c => c.type === 'Ready' && c.status === 'True') || !status.url)
      throw Error('Cloud Run service ' + service + ' is not ready.')
    if (deployment.application.iap) {
      const number = gcloud('projects', 'describe', project, '--format=value(projectNumber)')
      if (!/^\d+$/.test(number)) throw Error('Unable to identify the Cloud Run project.')
      // Use the exact origin registered for this deployment, even when the API
      // returns a second run.app hostname with a generated suffix.
      address = `https://${service}-${number}.${region}.run.app`
    } else address = status.url
  }
  const url = new URL(address)
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash ||
      url.pathname !== '/' || !url.hostname.includes('.') || url.hostname.endsWith('.localhost') ||
      url.hostname.endsWith('.local') || /^[0-9.]+$/.test(url.hostname))
    throw Error('WB_URL must be the deployed HTTPS origin without credentials, tokens or paths.')
  if (!process.env.WB_URL && deployment.application.iap) {
    const result = await fetch(url, {
      headers: { accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(15000),
    })
    if (result.status === 502 && result.headers.get('x-goog-iap-generated-response') === 'true' &&
        (await result.text()).includes('Empty Google Account OAuth client')) {
      const security = `https://console.cloud.google.com/security/iap?project=${project}`
      throw Error('Cloud Run is up. Open IAP → Applications → ' + service + ' → ⋮ → Settings → Custom OAuth at ' + security)
    }
    if (result.status >= 500) throw Error('Cloud Run sign-in failed with HTTP ' + result.status)
  }
  console.log(url.href)
  if (process.platform === 'darwin') execFileSync('/usr/bin/open', [url.href])
} catch (error) {
  console.error(error.message)
  console.error('No local workspace was started.')
  process.exitCode = 1
}
