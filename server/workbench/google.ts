import { GoogleAuth, Impersonated } from 'google-auth-library'
import { ensure, Problem, type Context } from './core'
import type { Settings, Dataset } from '../../src/corporate'
import { bucketOwners } from './config'
const scopes = ['https://www.googleapis.com/auth/cloud-platform']
export async function access(ctx: Context, account: string) {
  if (ctx.mode === 'local') return undefined
  try {
    const sourceClient = await new GoogleAuth({ scopes }).getClient()
    const client = new Impersonated({
      sourceClient,
      targetPrincipal: account,
      targetScopes: scopes,
      lifetime: 900,
    })
    const { token } = await client.getAccessToken()
    if (token) return token
  } catch {
    /* Permission failures never include SDK credential or header objects. */
  }
  throw new Problem('Cannot impersonate ' + account + '. Check ADC and scoped Token Creator access.', 403)
}
export async function google(token: string, url: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await fetch(url, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(25000),
    body: body ? JSON.stringify(body) : undefined,
  })
  return response
}
// Test the exact submitting principal. Vertex can canonicalize a project ID
// to its number, so verify the alias with Resource Manager before comparing.
export async function verifySubmissionIdentity(s: Settings, submit: string, call: typeof google = google) {
  const project = 'https://cloudresourcemanager.googleapis.com'
  const sa = 'https://iam.googleapis.com/v1/projects/-/serviceAccounts/' + encodeURIComponent(s.runner)
  const required = [
    'aiplatform.pipelineJobs.create',
    'aiplatform.pipelineJobs.get',
    'aiplatform.pipelineJobs.cancel',
  ]
  const detail = 'aiplatform.customJobs.get'
  const [act, permissions, projectInfo, metadata] = await Promise.all([
    call(submit, sa + ':testIamPermissions', { permissions: ['iam.serviceAccounts.actAs'] }),
    call(submit, project + '/v1/projects/' + s.project + ':testIamPermissions', {
      permissions: [...required, detail],
    }),
    call(submit, project + '/v3/projects/' + s.project),
    call(submit, 'https://' + s.region + '-aiplatform.googleapis.com/v1/' + s.metadataStore),
  ])
  ensure(
    act.ok && (await act.json()).permissions?.includes('iam.serviceAccounts.actAs'),
    'Submitter cannot act as the configured runtime service account.',
  )
  const grants = new Set<string>(permissions.ok ? (await permissions.json()).permissions : [])
  const missing = required.filter((permission) => !grants.has(permission))
  ensure(!missing.length, 'Check submitter access in ' + s.project + ' · ' + missing.join(', '))
  ensure(
    projectInfo.ok,
    'The submitter cannot read the execution project. Check resourcemanager.projects.get on ' +
      s.project +
      '.',
  )
  const info = await projectInfo.json()
  ensure(
    info.projectId === s.project && /^projects\/[1-9]\d*$/.test(info.name),
    'The execution project identity could not be confirmed.',
  )
  ensure(
    metadata.ok,
    metadata.status === 404
      ? 'The configured Vertex metadata store was not found. Confirm the project, region and store.'
      : 'The submitter cannot read the Vertex metadata store. Check aiplatform.metadataStores.get in ' +
          s.project +
          '.',
  )
  const name = (await metadata.json()).name
  const expected = '/locations/' + s.region + '/metadataStores/default'
  ensure(
    s.metadataStore === 'projects/' + s.project + expected &&
      (name === s.metadataStore || name === info.name + expected),
    'Vertex returned a metadata store outside the configured execution project or region.',
  )
  return { customJobs: grants.has(detail), metadataStore: name as string }
}

export async function verifyStorage(
  s: Settings,
  d: Dataset,
  evaluatorToken: string,
  call: typeof google = google,
) {
  const buckets = bucketOwners(s, d)
  const projects = new Map<string, Promise<string>>()
  const projectName = (id: string) => {
    let request = projects.get(id)
    if (!request) {
      request = call(evaluatorToken, 'https://cloudresourcemanager.googleapis.com/v3/projects/' + id).then(
        async (response) => {
          ensure(response.ok, 'Check evaluator access to storage project ' + id)
          const info = await response.json()
          ensure(
            info.projectId === id && /^projects\/[1-9]\d*$/.test(info.name),
            'Could not confirm storage project ' + id,
          )
          return info.name as string
        },
      )
      projects.set(id, request)
    }
    return request
  }
  await Promise.all(
    Array.from(buckets, async ([bucket, projectId]) => {
      const [res, owner] = await Promise.all([
        call(
          evaluatorToken,
          'https://storage.googleapis.com/storage/v1/b/' +
            bucket +
            '?fields=location,projectNumber,iamConfiguration,versioning',
        ),
        projectName(projectId),
      ])
      ensure(res.ok, 'Check evaluator access to bucket metadata on ' + bucket)
      const info = await res.json()
      ensure(owner === 'projects/' + info.projectNumber, 'Could not verify bucket ownership for ' + bucket)
      ensure(
        info.location.toLowerCase() === s.region,
        'Bucket ' + bucket + ' is outside the execution region.',
      )
      ensure(
        info.iamConfiguration?.uniformBucketLevelAccess?.enabled &&
          info.iamConfiguration?.publicAccessPrevention === 'enforced',
        'Enforce uniform private bucket IAM on ' + bucket,
      )
      if (bucket === new URL(s.artifactRoot).host)
        ensure(info.versioning?.enabled, 'Enable artifact versioning on ' + bucket)
    }),
  )
}

export async function checkGoogle(ctx: Context, s: Settings, d: Dataset, evaluatorToken: string) {
  const submit = await access(ctx, s.submitter)
  ensure(submit, 'No submitter token.')
  const [accessReport] = await Promise.all([
    verifySubmissionIdentity(s, submit),
    verifyStorage(s, d, evaluatorToken),
  ])
  return accessReport
}
