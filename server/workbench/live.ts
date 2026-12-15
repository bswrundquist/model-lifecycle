/** Bounded synthetic-only check through a deployed gateway and the actual worker. */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import { ensure, uid } from './core'
import type { Run, DashboardResponse, DashboardSnapshot, Review, Command } from '../../src/corporate'
import { applyUpdate, dashboardPath } from '../../src/workbench/updates'
import { handoffSchema } from './schemas'
const args = z
  .strictObject({
    origin: z.string().url().startsWith('https://'),
    model: z.string(),
    environments: z.array(z.string()).min(1).max(4),
    projects: z.array(z.string()).min(1),
    buckets: z.array(z.string()).min(1),
    catalogProject: z.string(),
    userTokenFile: z.string(),
    reviewerTokenFile: z.string(),
    evidence: z.string(),
  })
  .parse(JSON.parse(await readFile(process.argv[2], 'utf8')))
ensure(new URL(args.origin).origin === args.origin, 'Supply the gateway HTTPS origin only.')
const dir = resolve(args.evidence)
await mkdir(dir, { recursive: true, mode: 0o700 })
async function api<T>(path: string, body?: object, reviewer = false): Promise<T> {
  const token = (await readFile(reviewer ? args.reviewerTokenFile : args.userTokenFile, 'utf8')).trim()
  const response = await fetch(args.origin + '/api/wb/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    redirect: 'error',
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(180000),
  })
  ensure(
    response.ok,
    'Gateway returned HTTP ' +
      response.status +
      ' for ' +
      path +
      ' request ' +
      response.headers.get('x-request-id'),
  )
  return response.json()
}
let snapshot: DashboardSnapshot | undefined
const state = async () => {
  const response = await api<DashboardResponse>(dashboardPath(snapshot))
  snapshot = applyUpdate(snapshot, response)
  return snapshot
}
const current = await state()
ensure(
  current.mode === 'cloud' && current.catalog.project === args.catalogProject,
  'Choose the designated test deployment and catalog.',
)
let sourceRunId: string | undefined
for (const environment of args.environments) {
  const model = args.model
  const checkpoint = join(dir, model + '-' + environment + '.json')
  const binding = current.bindings.find((b) => b.model === model && b.environment === environment)
  const dataset = current.datasets.find((d) => d.id === binding?.dataset)
  ensure(
    dataset?.sensitivity === 'synthetic' &&
      dataset.rows <= 25000 &&
      args.buckets.includes(new URL(dataset.inputManifest).host),
    'Refusing non-test, large or unapproved input.',
  )
  let review: Review
  try {
    review = JSON.parse(await readFile(checkpoint, 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    ensure(
      !current.champions.some((c) => c.model === model && c.environment === environment),
      'Use a fresh synthetic model without an incumbent.',
    )
    review = await api<Review>('preflight', { model, environment, sourceRunId })
    ensure(review.ready, JSON.stringify(review.checks))
    await writeFile(checkpoint, JSON.stringify(review), { flag: 'wx', mode: 0o600 })
  }
  const r = review.resolved
  ensure(
    r &&
      r.model.id === model &&
      r.binding.environment === environment &&
      r.dataset.manifestSha256 === dataset.manifestSha256 &&
      r.dataset.sensitivity === 'synthetic',
    'Inconsistent review.',
  )
  const settings = r.settings
  ensure(
    args.projects.includes(settings.project) &&
      settings.budget <= 6 &&
      settings.timeoutSeconds <= 3600 &&
      settings.concurrency <= 2 &&
      settings.cpu <= 4 &&
      settings.memory <= 16,
    'Test resource limits exceeded.',
  )
  for (const root of [
    settings.pipelineRoot,
    settings.artifactRoot,
    settings.configRoot,
    settings.evaluationRoot,
  ])
    ensure(args.buckets.includes(new URL(root).host), 'Output bucket is outside the test allowlist.')
  const runId = review.runId
  const send = (request: Partial<Command>, reviewer = false) =>
    api<Run>('command', { runId, key: uid(), ...request }, reviewer)
  const cmd = { action: 'launch' as const, key: 'live-' + runId, request: review.request, hash: r.hash }
  let run = await send(cmd)
  ensure((await send(cmd)).operationId === run.operationId, 'Duplicate operation detected.')
  const deadline = Date.now() + 1000 * (settings.timeoutSeconds + 600)
  while (!run.handoff) {
    ensure(Date.now() < deadline, 'Observation deadline reached. Recover using this same evidence directory.')
    ensure(
      !run.error &&
        !['failed', 'rejected', 'cancelled'].includes(run.execution) &&
        run.evaluation !== 'ineligible' &&
        run.evaluation !== 'blocked',
      'Inspect failed or blocked run ' + runId,
    )
    if (run.pendingGate) {
      run = await send(
        {
          action: 'approve',
          gate: run.pendingGate,
          hash: run.pendingGate === 'training' ? r.hash : run.decision!.hash,
          reason: 'Bounded synthetic integration verification',
        },
        true,
      )
    } else if (run.accepted) {
      run = await send({ action: 'handoff', hash: run.decision!.hash })
    } else if (run.decision?.eligible) {
      run = await send({
        action: 'accept',
        hash: run.decision.hash,
        expectedRevision: run.decision.incumbentRevision,
      })
    } else {
      await wait(10000)
      const found = (await state()).runs.find((v) => v.id === runId)
      ensure(found, 'Cannot observe accepted operation.')
      run = found
    }
  }
  const handoff = handoffSchema.parse(run.handoff)
  ensure(
    handoff.receipt.job === r.job &&
      handoff.receipt.parity &&
      handoff.receipt.archiveUri === r.archiveUri &&
      handoff.receipt.card,
    'Missing target evidence.',
  )
  ensure((await api<{ valid: boolean }>('verify', run.handoff)).valid, 'Issued handoff verification failed.')
  await writeFile(join(dir, 'handoff-' + run.id + '.json'), JSON.stringify(run.handoff, null, 2), {
    mode: 0o600,
  })
  let visible = false
  for (let n = 0; n < 24 && !visible; n++) {
    const page = await api<{ events: { value: { digest: string } }[] }>(
      'history?' + new URLSearchParams({ kind: 'handoff', model, environment, id: handoff.id }),
    )
    visible = page.events.some((v) => v.value.digest === handoff.digest)
    if (!visible) await wait(5000)
  }
  ensure(visible, 'Handoff committed but not yet visible in BigQuery.')
  console.log(
    JSON.stringify({
      model,
      environment,
      runId,
      job: r.job,
      card: handoff.receipt.card.sha256,
      verified: true,
    }),
  )
  sourceRunId = runId
}
