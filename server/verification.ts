import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Connect, Plugin } from 'vite'
import { bindingForRun } from '../src/domain/bindings'
import { validProof } from '../src/domain/evidence'
import {
  referenceMeasurement,
  type ReplayResult,
  type ReplayRecord,
  type VerificationState,
} from '../src/domain/verification'
import { isTrusted, lastReplay, localRequest, readShared, saveReplay } from './workspace'

const exec = promisify(execFile)
function workspaceRecord(project: string, modelId: string): ReplayRecord | undefined {
  const db = readShared().db
  const model = db.models.find((m) => m.projectId === project && m.id === modelId)
  if (!model?.vertexSource || model.runtime.framework !== 'nearest-centroid') return
  const job = db.jobs.findLast((j) => {
    const r = j.measurement
    return (
      j.modelId === modelId &&
      j.projectId === project &&
      j.state === 'completed' &&
      j.evidenceKind === 'measured' &&
      r?.proof &&
      !r.proof.evaluatorRun &&
      r.modelVersion === model.pipelineVersion &&
      r.metric === 'roc_auc' &&
      validProof(model, r) &&
      isTrusted('measurement:' + r.proof.report.uri, r)
    )
  })
  if (!job?.measurement || !model.training) return
  const binding = bindingForRun(model.vertexSource.run, model.vertexSource.binding, {
    projectId: project,
    datasetId: model.training.datasetId,
    assignmentId: model.training.assignmentId,
  })
  if (!binding) return
  return {
    binding: { modelProject: project },
    nomination: { ...model.vertexSource, binding: binding.revision },
    measurement: job.measurement,
  }
}

async function replay(root: string, record: ReplayRecord): Promise<VerificationState> {
  try {
    const task = exec('uv', ['run', 'vertex/verify_roundtrip.py', '-'], {
      cwd: root,
      timeout: 180000,
    })
    task.child.stdin?.on('error', () => {
      /* Early process exit is reported by execFile. */
    })
    task.child.stdin?.end(JSON.stringify(record))
    const { stdout } = await task
    return { checkedAt: Date.now(), result: JSON.parse(stdout) as ReplayResult }
  } catch (error) {
    const e = error as { stderr?: string; killed?: boolean }
    const mismatch = e.stderr?.match(/^Replay mismatch: (.+)$/m)
    return {
      checkedAt: Date.now(),
      error:
        mismatch?.[1] ??
        (e.killed
          ? 'Verification timed out. Retry or run the terminal command for details.'
          : 'Could not verify the run. Check cloud read access and use the terminal command for details.'),
    }
  }
}

function replayKey(record: ReplayRecord) {
  return JSON.stringify([
    record.binding.modelProject,
    record.nomination.run,
    record.measurement.proof!.report.sha256,
  ])
}

const pending = new Map<string, Promise<VerificationState>>()

export async function checkMeasurement(
  root: string,
  record: ReplayRecord,
  force = false,
): Promise<VerificationState> {
  const key = replayKey(record)
  const active = pending.get(key)
  if (active) return active
  const previous = lastReplay(key)
  if (!force && previous.result) return previous
  const task = replay(root, record)
    .then((state) => {
      saveReplay(key, state)
      return state
    })
    .finally(() => pending.delete(key))
  pending.set(key, task)
  return task
}

function verificationHandler(root: string): Connect.NextHandleFunction {
  return async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== '/api/model-verification') return next()
    const send = (status: number, body: VerificationState) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    if (!localRequest(req))
      return send(403, { error: 'Open the local workspace to verify a model.' })
    if (req.method !== 'GET' && req.method !== 'POST')
      return send(405, { error: 'Use GET or POST.' })
    try {
      const project = url.searchParams.get('project') ?? ''
      const model = url.searchParams.get('model')
      const reference = !model && referenceMeasurement(project)
      const record: ReplayRecord | undefined = reference
        ? JSON.parse(await readFile(join(root, reference), 'utf8'))
        : model
          ? workspaceRecord(project, model)
          : undefined
      if (!record?.measurement.proof)
        return send(200, {
          reason:
            'Replay requires a completed Vertex centroid run and its verified built-in evaluation.',
        })
      const key = replayKey(record)
      const state =
        req.method === 'POST' ? await checkMeasurement(root, record, true) : lastReplay(key)
      return send(200, { ...state, running: pending.has(key), run: record.nomination.run, record })
    } catch {
      return send(503, { error: 'The verification record could not be read or saved.' })
    }
  }
}

export function verificationPlugin(): Plugin {
  return {
    name: 'model-verification',
    configureServer(s) {
      s.middlewares.use(verificationHandler(s.config.root))
    },
    configurePreviewServer(s) {
      s.middlewares.use(verificationHandler(s.config.root))
    },
  }
}
