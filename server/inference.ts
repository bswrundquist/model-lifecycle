import { execFile } from 'node:child_process'
import { isDeepStrictEqual, promisify } from 'node:util'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Connect, Plugin } from 'vite'
import { activeBinding, devBinding } from '../src/domain/bindings'
import type { InferenceState } from '../src/domain/inference'
import { localRequest } from './workspace'

const exec = promisify(execFile)
type Container = {
  image: string
  command?: string[]
  args?: string[]
  env?: { name: string; value: string }[]
}
type Template = { containers: Container[]; serviceAccount: string }
interface Release {
  project: string
  region: string
  binding: string
  job: string
  modelVersion: string
  image: string
  snapshot: { sha256: string }
  expected: number
  predictionDate: string
  table: string
  receiptRoot: string
  canary: { risk_score: number }
}

function matches(template: Template, release: Release) {
  const [container] = template.containers
  const config = container?.env?.find((e) => e.name === 'RELEASE_JSON')?.value
  return (
    template.containers.length === 1 &&
    container.image === release.image &&
    !container.command?.length &&
    !container.args?.length &&
    !!config &&
    isDeepStrictEqual(JSON.parse(config), release) &&
    template.serviceAccount === 'ml-dev-inference@' + release.project + '.iam.gserviceaccount.com'
  )
}

function handler(root: string): Connect.NextHandleFunction {
  let launching = false
  let submittedAt = 0
  let previousExecution: string | undefined
  return async (req, res, next) => {
    if (req.url?.split('?')[0] !== '/api/dev-inference/60d') return next()
    const send = (code: number, data: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(data))
    }
    if (!localRequest(req)) return send(403, { error: 'Open the local workspace to access inference.' })
    if (req.method !== 'GET' && req.method !== 'POST') return send(405, { error: 'Use GET or POST.' })
    const launch = req.method === 'POST'
    if (launch && (launching || Date.now() - submittedAt < 8000))
      return send(409, { error: 'An execution was just requested.' })
    if (launch) launching = true
    try {
      const r: Release = JSON.parse(await readFile(join(root, 'inference/release.json'), 'utf8'))
      const pinned = devBinding(r.binding)
      if (!pinned || pinned.project !== r.project || pinned.region !== r.region)
        throw Error('The reference deployment does not match a registered Dev binding.')
      const active = activeBinding('dev')
      const [p, d, t] = r.table.split('.')
      const state: InferenceState = {
        status: 'ready',
        project: r.project,
        version: r.modelVersion,
        image: r.image,
        day: r.predictionDate,
        expected: r.expected,
        tableUrl:
          'https://console.cloud.google.com/bigquery?project=' +
          p +
          '&p=' +
          p +
          '&d=' +
          d +
          '&t=' +
          t +
          '&page=table',
      }
      if (pinned.revision !== active.revision) {
        state.replayBlocked =
          'This release belongs to the earlier Dev binding in ' +
          r.project +
          '. Replays require a release pinned to the active binding in ' +
          active.project +
          '.'
        if (launch) return send(409, { error: state.replayBlocked })
        if (new URL(req.url ?? '/', 'http://localhost').searchParams.get('inspect') !== '1')
          return send(200, { ...state, status: 'reference' })
      }
      const { stdout } = await exec('gcloud', ['auth', 'print-access-token'], { timeout: 15000 })
      const cloud = async (url: string, method = 'GET', body?: object) => {
        const response = await fetch(url, {
          method,
          headers: { Authorization: 'Bearer ' + stdout.trim(), 'Content-Type': 'application/json' },
          body: body && JSON.stringify(body),
          signal: AbortSignal.timeout(20000),
        })
        if (!response.ok)
          throw Error(
            'Cloud request failed (' + response.status + '). Check the deployment and cloud access.',
          )
        return response.json()
      }
      const base =
        'https://run.googleapis.com/v2/projects/' +
        r.project +
        '/locations/' +
        r.region +
        '/jobs/' +
        r.job
      const job = await cloud(base)
      if (!matches(job.template.template, r))
        throw Error('The deployed worker differs from the pinned Dev release.')
      const id = job.latestCreatedExecution?.name?.split('/').at(-1)
      if (submittedAt && previousExecution === id && Date.now() - submittedAt < 30000) {
        return send(launch ? 202 : 200, { ...state, status: 'running' })
      }
      if (id) {
        const execution = await cloud(base + '/executions/' + encodeURIComponent(id))
        const completed = execution.conditions?.find((c: { type: string }) => c.type === 'Completed')
        state.execution = id
        state.executionUrl =
          'https://console.cloud.google.com/run/jobs/executions/details/' +
          r.region +
          '/' +
          id +
          '?project=' +
          r.project
        state.finished = execution.completionTime
        if (!execution.completionTime) state.status = 'running'
        else if (completed?.state !== 'CONDITION_SUCCEEDED' || !matches(execution.template, r)) {
          state.status = 'failed'
          state.detail = completed?.message || 'Execution did not verify the pinned release.'
        } else {
          try {
            const [bucket, ...parts] = r.receiptRoot.slice(5).split('/')
            const path = encodeURIComponent([...parts, id + '.json'].join('/'))
            const proof = await cloud(
              'https://storage.googleapis.com/storage/v1/b/' + bucket + '/o/' + path + '?alt=media',
            )
            if (
              proof.execution !== id ||
              proof.image !== r.image ||
              proof.modelVersion !== r.modelVersion ||
              proof.table !== r.table ||
              proof.snapshot !== r.snapshot.sha256 ||
              proof.expected !== r.expected ||
              proof.persisted !== r.expected ||
              proof.duplicates !== 0 ||
              typeof proof.writer !== 'string' ||
              !proof.writer ||
              proof.inserted !== (proof.writer === id ? r.expected : 0) ||
              Math.abs(proof.knownScore - r.canary.risk_score) > 1e-12 ||
              !Number.isFinite(proof.knownScore) ||
              !/^[a-f0-9]{64}$/.test(proof.sha256)
            )
              throw Error('Cloud execution receipt differs from the pinned deployment.')
            state.status = 'verified'
            state.receipt = proof
          } catch (error) {
            state.status = 'failed'
            state.detail =
              error instanceof Error ? error.message : 'Could not verify the execution receipt.'
          }
        }
      }
      if (launch && state.status !== 'running') {
        await cloud(base + ':run', 'POST', { etag: job.etag })
        previousExecution = id
        submittedAt = Date.now()
        state.status = 'running'
        delete state.receipt
        delete state.finished
        delete state.execution
        delete state.executionUrl
      }
      send(launch ? 202 : 200, state)
    } catch (error) {
      send(503, {
        error: error instanceof Error ? error.message : 'Could not read the Dev deployment.',
      })
    } finally {
      if (launch) launching = false
    }
  }
}

export function inferencePlugin(): Plugin {
  return {
    name: 'dev-batch-inference',
    configureServer(s) {
      s.middlewares.use(handler(s.config.root))
    },
    configurePreviewServer(s) {
      s.middlewares.use(handler(s.config.root))
    },
  }
}
