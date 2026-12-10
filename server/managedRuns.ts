import { execFile } from 'node:child_process'
import { promisify, isDeepStrictEqual } from 'node:util'
import type { LaunchReceipt } from '../src/domain/pipelines'
import type { VertexRun } from '../src/domain/vertex'
import { cloudJson, readNomination, type Job, type Read } from './vertexOutput'
import { getLaunch, updateLaunch } from './pipelines'
import { receiptFingerprint, submitReserved } from './submission'

import { loadTrainingResult, validationSchema, type Validation } from './trainingResultIndex'

const exec = promisify(execFile)
export type { Validation } from './trainingResultIndex'
export interface VerifiedRun extends VertexRun {
  validation?: Validation
  seconds?: number
  fitSeconds?: number
}

export async function inspectLaunch(receipt: LaunchReceipt, read: Read): Promise<VerifiedRun> {
  const { request, run } = receipt
  const url = new URL('https://' + receipt.region + '-aiplatform.googleapis.com/v1/' + run)
  const job = await cloudJson<Job>(url, read)
  const state = job.state.replace(/^PIPELINE_STATE_/, '')
  const row: VerifiedRun = { name: run, state }
  const args = {
    inputs_manifest: receipt.pins.input,
    ...(Object.keys(receipt.parameters).length && { training_parameters: receipt.parameters }),
  }
  if (
    job.serviceAccount !== receipt.runner ||
    job.labels.ml_project !== request.project ||
    job.labels.ml_binding !== request.binding ||
    job.labels.ml_purpose !== receipt.kind ||
    job.labels.ml_receipt !== receiptFingerprint(receipt) ||
    job.name !== run ||
    (receipt.kind !== 'trial' &&
      receipt.recipe.template.startsWith('https://') &&
      job.templateUri !== receipt.recipe.template) ||
    job.runtimeConfig?.gcsOutputDirectory.replace(/\/$/, '') !== receipt.root.replace(/\/$/, '') ||
    !isDeepStrictEqual(job.runtimeConfig?.parameterValues, args)
  )
    throw Error('Vertex execution differs from the reserved launch receipt.')
  if (state === 'SUCCEEDED') {
    try {
      const config = {
        project: receipt.cloudProject,
        region: receipt.region,
        modelProject: request.project,
        binding: request.binding,
        runner: receipt.runner,
        root: receipt.root,
      }
      const ingested = receipt.kind === 'train'
        ? await loadTrainingResult({ config, job, read })
        : { state: 'legacy' as const }
      if (ingested.state === 'pending') return { ...row, state: 'INGESTING' }
      const nomination = ingested.state === 'received'
        ? ingested.output
        : await readNomination(config, job, read, receipt.kind === 'trial' ? 'trial' : 'challenger')
      const source = {
        ...nomination.source,
        recipe: receipt.recipe,
        parameters: receipt.parameters,
        ...(receipt.experiment && {
          experiment: receipt.experiment,
        }),
      }
      if (ingested.state === 'received') {
        const training = nomination.report.training_data
        if (
          training?.dataset_version_id !== receipt.request.dataset ||
          training.split_version_id !== receipt.request.split ||
          training.target !== receipt.target ||
          training.prediction_horizon_days !== receipt.horizon ||
          nomination.report.runtime.framework !== receipt.recipe.family
        )
          throw Error('The ingested lineage or recipe differs from the launch receipt.')
        row.validation = ingested.output.validation
        row.trainingMetrics = ingested.output.trainingMetrics
      } else {
        const validation = exec('uv', ['run', 'data/validate_recipe.py'], {
          timeout: 180000,
          maxBuffer: 1024 * 1024,
        })
        validation.child.stdin?.on('error', () => {
          /* The process result reports early termination. */
        })
        validation.child.stdin?.end(JSON.stringify({ receipt, report: nomination.report, source }))
        const { stdout } = await validation
        row.validation = validationSchema.parse(JSON.parse(stdout))
      }
      row.report = nomination.report
      row.source = source
      if (job.startTime && job.endTime)
        row.seconds = (Date.parse(job.endTime) - Date.parse(job.startTime)) / 1000
      const fit = job.jobDetail?.taskDetails?.find(
        (t) => t.taskName === 'fit-tree' || t.taskName === 'fit-sample-model',
      )
      if (fit?.endTime && fit.startTime)
        row.fitSeconds = (Date.parse(fit.endTime) - Date.parse(fit.startTime)) / 1000
      updateLaunch(request.id, 'completed', 'verified')
    } catch (error) {
      row.error = error instanceof Error ? error.message : 'Invalid pipeline output.'
      updateLaunch(request.id, 'completed', 'attention', row.error)
    }
  } else if (['FAILED', 'CANCELLED', 'EXPIRED'].includes(state)) {
    row.failure = job.error?.message || state
    updateLaunch(request.id, 'failed', 'pending', row.failure)
  } else {
    updateLaunch(request.id, 'running', 'pending')
  }
  return row
}
export async function reconcileLaunch(receipt: LaunchReceipt, read: Read): Promise<VerifiedRun> {
  if (getLaunch(receipt.request.id)?.state === 'reserved') await submitReserved(receipt)
  return inspectLaunch(receipt, read)
}
