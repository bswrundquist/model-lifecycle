import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Connect, Plugin } from 'vite'
import { activeBinding, matchesBinding } from '../src/domain/bindings'
import { bundledHorizon } from '../src/domain/families'
import { resourcesFor } from '../src/domain/cloud'
import { validateReceipt } from '../src/domain/published'
import { localRequest, readShared } from './workspace'

const exec = promisify(execFile)

function patientDataHandler(root: string): Connect.NextHandleFunction {
  let publishing = false
  return async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const creating = url.pathname === '/api/patient-dataset'
    if (!creating && url.pathname !== '/api/patient-holdout') return next()
    function reply(status: number, value: unknown) {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    if (req.method !== 'POST' || !localRequest(req))
      return reply(403, { error: 'Open the local workspace to publish data.' })
    const values = url.searchParams
    const binding = activeBinding('dev'),
      db = readShared().db
    const project = db.projects.find((p) => p.id === values.get('project'))
    const input = project && binding.horizons[project.id]
    if (
      !project ||
      !bundledHorizon(project.id) ||
      !input ||
      !matchesBinding(resourcesFor(project, 'dev'), binding) ||
      binding.revision !== values.get('binding')
    )
      return reply(409, { error: 'Select a project with the current Dev data binding.' })
    let args: string[]
    if (creating) {
      const name = values.get('name')?.trim(),
        start = values.get('start') ?? '',
        end = values.get('end') ?? ''
      if (
        !name ||
        name.length > 100 ||
        ![start, end].every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)) ||
        end < start
      )
        return reply(400, { error: 'Enter a dataset name and an ordered date range.' })
      args = ['create', '--', name, start, end]
    } else {
      const dataset = db.datasets.find(
        (d) => d.projectId === project.id && d.id === values.get('dataset'),
      )
      const slice = dataset?.published?.sourceSnapshot
      const ref = slice ? dataset?.published?.snapshotRef : input.dataset
      const expectedRoot = 'gs://' + binding.dataBucket + '/' + project.id
      if (
        !dataset ||
        !ref ||
        (slice &&
          (slice.sha256 !== input.dataset.sha256 ||
            slice.generation !== input.dataset.generation ||
            slice.uri !== input.dataset.uri)) ||
        !/^[a-f0-9]{64}$/.test(ref.sha256) ||
        ref.uri !== expectedRoot + '/datasets/' + ref.sha256 + '/manifest.json' ||
        dataset.id !== 'gcs-dataset-' + ref.sha256 ||
        dataset.manifest !== ref.uri ||
        dataset.manifestGeneration !== ref.generation
      )
        return reply(409, { error: 'Select a registered snapshot from the current Dev source.' })
      const validation = Number(values.get('validation')),
        held = Number(values.get('held'))
      if (
        ![validation, held].every((v) => Number.isSafeInteger(v) && v > 0) ||
        validation + held >= 10000
      )
        return reply(400, { error: 'Leave a positive share for training, validation and holdout.' })
      args = ['split', JSON.stringify(ref), String(validation), String(held)]
    }
    if (publishing)
      return reply(409, { error: 'A dataset operation is running. Retry when it finishes.' })
    publishing = true
    try {
      const { stdout } = await exec(
        'uv',
        ['run', 'data/prepare_dataset.py', project.id, binding.revision, ...args],
        { cwd: root, timeout: 240000, maxBuffer: 2 * 1024 * 1024 },
      )
      const result = JSON.parse(stdout)
      validateReceipt(result, project)
      reply(200, result)
    } catch (error) {
      const detail = String((error as { stderr?: string }).stderr ?? '').match(
        /^ValueError: ([^\r\n]{1,240})$/m,
      )?.[1]
      reply(detail ? 422 : 502, {
        error: detail ?? 'Could not publish data. Check Dev Cloud Storage access and retry.',
      })
    } finally {
      publishing = false
    }
  }
}

export function patientHoldoutPlugin(): Plugin {
  return {
    name: 'patient-datasets-and-holdouts',
    configureServer(server) {
      server.middlewares.use(patientDataHandler(server.config.root))
    },
    configurePreviewServer(server) {
      server.middlewares.use(patientDataHandler(server.config.root))
    },
  }
}
