import { loadTrainingResult } from './trainingResultIndex'
import { execFile } from 'node:child_process'
import { cloudJson, cloudReader, readNomination, type Job, type Read } from './vertexOutput'
import { promisify } from 'node:util'
import type { Connect, Plugin } from 'vite'
import { activeBinding, bindingForRun, type StageBinding } from '../src/domain/bindings'
import { trainSchema, recipeIdentity, recipeName } from '../src/domain/pipelines'
import { z } from 'zod'
import {
  getLaunch,
  pipelineCapability,
  PipelineError,
  reserveLaunch,
  trainingReservations,
  historicalRecipe,
} from './pipelines'
import { submitReserved, recoverSubmitted, receiptFingerprint } from './submission'
import { inspectLaunch } from './managedRuns'
import { experiment } from './explorations'
import { checkMeasurement } from './verification'
import { readShared, trustReceipt, verifiedNominee, database, localRequest } from './workspace'
import { byId } from '../src/domain/types'
import type { HeldOutResult } from '../src/domain/vertex'
import dev from '../infra/dev/terraform.tfvars.json' with { type: 'json' }
import type { VertexConnection, VertexFeed, VertexRun } from '../src/domain/vertex'

const exec = promisify(execFile)
type VerifiedOutput = Awaited<ReturnType<typeof readNomination>> & Pick<VertexRun, 'validation' | 'trainingMetrics'>
export function evaluationFailure(
  error: unknown,
  binding: StageBinding,
  checkingAccess = false,
): PipelineError {
  const failure = error instanceof Error ? error : new Error()
  const stderr = 'stderr' in failure ? String(failure.stderr) : ''
  if (/iam\.serviceAccounts\.getAccessToken/.test(stderr) && binding.evaluator)
    return new PipelineError(
      'The server credentials need permission to impersonate ' +
        binding.evaluator +
        ' for held-out scoring (iam.serviceAccounts.getAccessToken).',
      403,
    )
  if (/DefaultCredentialsError|Reauthentication is needed|invalid_grant/i.test(stderr))
    return new PipelineError(
      'Refresh the server’s Google application-default credentials and try again.',
      403,
    )
  if ('killed' in failure && failure.killed)
    return new PipelineError('The evaluator connection timed out. Try again.', 504)
  if (checkingAccess)
    return new PipelineError(
      'Could not authenticate the evaluator. Check the server’s Google application-default credentials and evaluator access.',
      502,
    )
  const validation = stderr.match(/^ValueError: ([^\r\n]{1,240})$/m)
  if (validation)
    return new PipelineError('Evaluation could not verify the model. ' + validation[1], 422)
  return new PipelineError(
    'Held-out evaluation failed. Check the server’s evaluator credentials, access to the pinned model and split, and BigQuery registration in ' +
      binding.project +
      '. Retry this challenger after correcting the issue.',
    502,
  )
}

export function connection(binding: StageBinding, modelProject: string): VertexConnection {
  return {
    project: binding.project,
    region: binding.region,
    modelProject,
    runner: binding.runner,
    root: binding.root.replace('{model}', modelProject),
    binding: binding.revision,
  }
}
export const devConnection = connection(activeBinding('dev'), dev.model_project)

export async function discover(
  config: VertexConnection,
  read: Read,
  verified = new Map<string, VerifiedOutput>(),
  createdAfter?: string,
  managed = false,
  inspect = inspectLaunch,
): Promise<VertexFeed> {
  const host = 'https://' + config.region + '-aiplatform.googleapis.com'
  const base = new URL(
    `/v1/projects/${config.project}/locations/${config.region}/pipelineJobs`,
    host,
  )
  base.search = new URLSearchParams({
    filter:
      'labels.ml_project = "' +
      config.modelProject +
      '"' +
      (createdAfter ? ' AND create_time > "' + createdAfter + '"' : ''),
    readMask: 'name,displayName,createTime,state,serviceAccount,labels,error',
    pageSize: '100',
    orderBy: 'createTime asc',
  }).toString()
  const runs: VertexRun[] = []
  let token: string | undefined
  do {
    if (token) base.searchParams.set('pageToken', token)
    const page = await cloudJson<{ pipelineJobs?: Job[]; nextPageToken?: string }>(base, read)
    for (const job of page.pipelineJobs ?? []) {
      if (
        job.labels?.ml_project !== config.modelProject ||
        job.serviceAccount !== config.runner ||
        (job.labels.ml_binding && job.labels.ml_binding !== config.binding)
      )
        continue
      if (
        ['qualification', 'trial'].includes(job.labels.ml_purpose) ||
        /\/ml-(?:qual|trial)-/.test(job.name)
      )
        continue
      const row: VertexRun = {
        name: job.name,
        state: job.state.replace(/^PIPELINE_STATE_/, ''),
        displayName: job.displayName,
        createdAt: job.createTime,
      }
      if (job.error?.message)
        row.failure = job.error.message.split('Remediate access')[0].slice(0, 450).trim()
      runs.push(row)
      const record = managed ? getLaunch(job.name.split('/').at(-1)!) : undefined
      if (record && (record.receipt.run !== job.name || record.receipt.kind !== 'train')) {
        runs.pop()
        continue
      }
      if (record)
        row.displayName = recipeName(record.receipt.recipe) + ' · ' + record.receipt.recipe.version
      // Jobs launched by another workspace require its receipt to establish provenance.
      if (job.labels.ml_purpose === 'train' && !record) {
        runs.pop()
        continue
      }
      const key = [config.binding, config.root, job.name].join('|')
      const previous = verified.get(key)
      const fingerprint = record && receiptFingerprint(record.receipt)
      if (
        previous &&
        row.state === 'SUCCEEDED' &&
        (!record || job.labels.ml_receipt === fingerprint)
      ) {
        Object.assign(row, previous)
        continue
      }
      try {
        if (record) {
          const validationKey = 'training-validation:' + row.name + ':' + fingerprint
          // A terminal run's nominee and validation are immutable and refer to its exact receipt.
          if (
            row.state === 'SUCCEEDED' &&
            record.output === 'verified' &&
            job.labels.ml_receipt === fingerprint
          ) {
            const saved = database()
              .prepare(
                `SELECT n.body AS nominee, v.body AS validation FROM verified n JOIN verified v
               ON v.identity=? WHERE n.identity=?`,
              )
              .get(validationKey, 'nominee:' + row.name)
            if (saved) {
              const score = JSON.parse(String(saved.validation))
              const output: VerifiedOutput = {
                ...JSON.parse(String(saved.nominee)),
                ...('validation' in score ? score : { validation: score }),
              }
              verified.set(key, output)
              Object.assign(row, output)
              continue
            }
          }
          if (record.state === 'reserved') await recoverSubmitted(record.receipt)
          const result = await inspect(record.receipt, read)
          if (result.report && result.source) {
            const nomination = { report: result.report, source: result.source }
            trustReceipt('nominee:' + row.name, nomination)
            const validation = result.validation
            const { trainingMetrics } = result
            if (validation) trustReceipt(
              validationKey,
              trainingMetrics ? { validation, trainingMetrics } : validation,
            )
            verified.set(key, { ...nomination, validation, trainingMetrics })
          }
          Object.assign(row, result)
          continue
        }
        if (row.state !== 'SUCCEEDED') continue
        const details = new URL('/v1/' + job.name, host)
        details.searchParams.set(
          'fields',
          'name,endTime,labels,templateUri,jobDetail(taskDetails(outputs))',
        )
        const result = await cloudJson<Job>(details, read)
        const ingested = await loadTrainingResult({ config, job: result, read })
        if (ingested.state === 'pending') {
          row.state = 'INGESTING'
          continue
        }
        const nomination = ingested.state === 'received'
          ? ingested.output
          : await readNomination(config, result, read)
        if (managed && result.templateUri && config.binding) {
          const version = historicalRecipe(config.binding, config.modelProject, result.templateUri)
          if (version) trustReceipt('historical-recipe:' + job.name, recipeIdentity(version))
        }
        verified.set(key, nomination)
        Object.assign(row, nomination)
      } catch (error) {
        row.error = error instanceof Error ? error.message : 'Could not read this run’s output.'
      }
    }
    token = page.nextPageToken
  } while (token)
  return { connection: config, runs, checkedAt: Date.now() }
}

/** The local workspace uses the configured Dev runner and verified Vertex reports. */
export function vertexPlugin(): Plugin {
  const cache = new Map<string, { expires: number; feed: Promise<VertexFeed> }>()
  const verified = new Map<string, VerifiedOutput>()
  async function load(
    modelProject: string,
    includeEarlier = false,
    binding = activeBinding('dev'),
  ) {
    return discover(
      connection(binding, modelProject),
      await cloudReader(),
      verified,
      includeEarlier ? undefined : '2026-12-06T14:19:31Z', // Start of the clean Dev workspace.
      true,
    )
  }
  function cachedRuns(project: string, binding: StageBinding, historical: boolean) {
    const key = [binding.revision, project, historical].join('|')
    const previous = cache.get(key)
    if (previous && Date.now() < previous.expires) return previous.feed
    const entry = { expires: Infinity, feed: load(project, historical, binding) }
    entry.feed = entry.feed.finally(() => {
      entry.expires = Date.now() + (historical ? 60000 : 15000)
    })
    cache.set(key, entry)
    return entry.feed
  }
  let snapshotCache:
    | { cursor: number; binding: string; at: number; result: Promise<unknown> }
    | undefined
  function syncDeliveries(cursor: number) {
    const binding = activeBinding('dev').revision
    if (
      !snapshotCache ||
      snapshotCache.binding !== binding ||
      snapshotCache.cursor !== cursor ||
      Date.now() - snapshotCache.at >= 60000
    ) {
      const result = exec(
        'uv',
        ['run', 'data/delivery_snapshots.py', '--after', String(cursor), '--binding', binding],
        {
          cwd: process.cwd(),
          timeout: 300000,
          maxBuffer: 32 * 1024 * 1024,
        },
      ).then(({ stdout }) => JSON.parse(stdout) as unknown)
      snapshotCache = { cursor, binding, at: Date.now(), result }
    }
    return snapshotCache.result
  }
  const handler: Connect.NextHandleFunction = async (req, res, next) => {
    const endpoint = req.url?.split('?')[0]
    const snapshots = endpoint === '/api/dataset-snapshots'
    const capabilities = endpoint === '/api/vertex/capability'
    const training = endpoint === '/api/vertex/train'
    const scoring = endpoint === '/api/vertex/evaluate'
    const evaluatorAccess = endpoint === '/api/vertex/evaluator-access'
    if (
      !capabilities &&
      !snapshots &&
      !training &&
      !scoring &&
      !evaluatorAccess &&
      endpoint !== '/api/vertex/challengers'
    )
      return next()
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    if (
      req.method !== (snapshots || training || scoring || evaluatorAccess ? 'POST' : 'GET') ||
      !localRequest(req)
    ) {
      res.statusCode = 403
      res.end(
        JSON.stringify({ error: 'Open the workspace on localhost to use its Vertex connection.' }),
      )
      return
    }
    try {
      const params = new URL(req.url!, 'http://localhost').searchParams
      const project = params.get('project') ?? devConnection.modelProject
      const binding = activeBinding('dev')
      if (!snapshots && !capabilities && !Object.hasOwn(binding.horizons, project)) {
        res.statusCode = 400
        res.end(JSON.stringify({ error: 'Select a configured training project.' }))
        return
      }
      if (evaluatorAccess) {
        if (
          params.size ||
          req.headers['transfer-encoding'] ||
          Number(req.headers['content-length'] || 0)
        )
          throw new PipelineError('The access check uses the current Dev evaluator.', 400)
        await exec(
          'uv',
          ['run', 'data/score_challenger.py', '--check-evaluator-access', binding.revision],
          {
            timeout: 45000,
            maxBuffer: 32768,
          },
        ).catch((error: unknown) => {
          throw evaluationFailure(error, binding, true)
        })
        res.end(JSON.stringify({ binding: binding.revision, evaluator: binding.evaluator ?? null }))
        return
      }
      if (capabilities) {
        const db = readShared().db
        res.end(
          JSON.stringify({
            ...pipelineCapability(db, byId(db.projects, project)),
            reservations: trainingReservations(project),
          }),
        )
        return
      }
      if (training) {
        const request = trainSchema.parse(Object.fromEntries(params))
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0))
          throw new PipelineError('Training accepts only the reviewed selection.', 400)
        const receipt = reserveLaunch(request)
        const run = await submitReserved(receipt)
        for (const historical of [false, true])
          cache.delete([receipt.request.binding, project, historical].join('|'))
        res.end(JSON.stringify({ id: request.id, run, binding: receipt.request.binding }))
        return
      }
      if (scoring) {
        const run = params.get('run') ?? ''
        const original = readShared().db.models.find(
          (m) => m.projectId === project && m.vertexSource?.run === run,
        )
        const origin = bindingForRun(
          run,
          params.get('binding') || original?.vertexSource?.binding,
          original?.training && {
            projectId: project,
            datasetId: original.training.datasetId,
            assignmentId: original.training.assignmentId,
          },
        )
        if (!origin) {
          res.statusCode = 400
          res.end(JSON.stringify({ error: 'Select a run from a registered Dev binding.' }))
          return
        }
        const key = [
          origin.revision,
          connection(origin, project).root,
          run.replace('projects/' + origin.project + '/', 'projects/' + origin.number + '/'),
        ].join('|')
        const record = getLaunch(run.split('/').at(-1)!)
        let nomination = verified.get(key)
        if (record?.receipt.kind === 'trial') {
          const exp = experiment(record.receipt.experiment!)
          if (exp.nomination?.trial !== record.receipt.request.id || !original?.vertexSource)
            throw new PipelineError('Nominate a verified trial before held-out evaluation.')
          nomination = verifiedNominee(original.vertexSource)
          if (!nomination) throw new PipelineError('Unverified trial nomination.')
        } else {
          if (!nomination) await load(project, true, origin)
          nomination = verified.get(key)
        }
        if (nomination?.report.project_id !== project) {
          res.statusCode = 404
          res.end(JSON.stringify({ error: 'Refresh runs and select a verified Dev challenger.' }))
          return
        }
        const { stdout } = await exec(
          'uv',
          [
            'run',
            'data/score_challenger.py',
            JSON.stringify(nomination.report),
            JSON.stringify(nomination.source),
            origin.revision,
          ],
          { timeout: 300000 },
        ).catch((error: unknown) => {
          throw evaluationFailure(error, origin)
        })
        const result: HeldOutResult = JSON.parse(stdout)
        if (!result.proof) throw Error('The evaluator returned an incomplete receipt.')
        trustReceipt('measurement:' + result.proof.report.uri, result)
        // Keep promotion independent of the local replay and share its result across browsers.
        if (
          nomination.report.runtime.framework === 'nearest-centroid' &&
          (!record ||
            (record.receipt.kind === 'train' && record.receipt.recipe.source === 'Built-in'))
        )
          void checkMeasurement(process.cwd(), {
            binding: { modelProject: project },
            nomination: nomination.source,
            measurement: result,
          }).catch((error) => console.error('Could not save the model replay result.', error))
        res.end(stdout)
        return
      }
      if (snapshots) {
        if (params.get('binding') !== binding.revision)
          throw Error('Delivery binding changed. Refresh the workspace.')
        const text = new URL(req.url!, 'http://localhost').searchParams.get('after') ?? '0'
        if (!/^\d{1,12}$/.test(text)) {
          res.statusCode = 400
          res.end(JSON.stringify({ error: 'Invalid delivery cursor.' }))
          return
        }
        res.end(JSON.stringify(await syncDeliveries(Number(text))))
        return
      }
      const feed = await cachedRuns(project, binding, false)
      const older = database()
        .prepare(
          `SELECT DISTINCT json_extract(receipt,'$.request.binding') binding,
        json_extract(receipt,'$.run') run FROM pipeline_launches
        WHERE json_extract(receipt,'$.request.project')=? AND json_extract(receipt,'$.kind')='train'
        AND json_extract(receipt,'$.request.binding')<>?`,
        )
        .all(project, binding.revision)
      const earlier = new Set<string>()
      const runs = [...feed.runs]
      for (const row of older) {
        if (earlier.has(String(row.binding))) continue
        const original = bindingForRun(String(row.run), String(row.binding))
        if (original)
          runs.unshift(
            ...(await cachedRuns(project, original, true)).runs.filter((r) =>
              older.some((row) => row.run === r.name),
            ),
          )
        earlier.add(String(row.binding))
      }
      res.end(JSON.stringify({ ...feed, runs }))
    } catch (e) {
      res.statusCode = e instanceof PipelineError ? e.status : e instanceof z.ZodError ? 400 : 502
      res.end(
        JSON.stringify({
          error: snapshots
            ? 'Delivery sync failed. Check the Dev GCS credentials, ready.json, pinned delivery and label watermark, then retry.'
            : e instanceof Error
              ? e.message
              : 'Vertex is unavailable.',
        }),
      )
    }
  }
  return {
    name: 'local-vertex-challengers',
    configureServer(server) {
      server.middlewares.use(handler)
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler)
    },
  }
}
