import type { ExecutionStep, Run } from '../corporate'

export function stepStatus(step: ExecutionStep): string {
  if (step.state === 'RUNNING') {
    switch (step.computeState) {
      case 'JOB_STATE_QUEUED':
      case 'JOB_STATE_PENDING':
        return 'Waiting for compute'
      case 'JOB_STATE_RUNNING':
        return 'Compute running'
      case 'JOB_STATE_SUCCEEDED':
        return 'Compute finished'
      case 'JOB_STATE_FAILED':
        return 'Compute failed'
      case 'JOB_STATE_CANCELLING':
        return 'Cancelling compute'
      case 'JOB_STATE_CANCELLED':
        return 'Compute cancelled'
      default:
        return 'Task active · compute state unavailable'
    }
  }
  return step.state.slice(0, 1) + step.state.slice(1).toLowerCase().replaceAll('_', ' ')
}

export function trainingStatus(
  run: Pick<Run, 'execution' | 'jobState' | 'steps'> & { resolved: { job: string } },
): string {
  if (run.execution !== 'running' || !run.resolved.job?.startsWith('projects/')) return run.execution
  const trainer = run.steps?.find((step) => step.role === 'trainer')
  if (trainer) {
    if (trainer.state === 'SUCCEEDED') return 'succeeded'
    if (trainer.state === 'RUNNING' && !trainer.computeState) return 'task active'
    return stepStatus(trainer)
  }
  if (run.jobState === 'PIPELINE_STATE_PENDING' || run.jobState === 'PIPELINE_STATE_QUEUED')
    return 'pipeline queued'
  return run.jobState ? 'pipeline active' : 'submitting'
}

export function vertexLabel(value: string): string {
  if (!value.startsWith('PIPELINE_STATE_')) return value
  return 'Vertex · ' + value.slice('PIPELINE_STATE_'.length).toLowerCase().replaceAll('_', ' ')
}

// A Vertex PipelineJob can be RUNNING for minutes before a worker is
// provisioned. Don't announce fitting from the pipeline state alone.
export function activeLabel(run: Run): string {
  if (run.execution === 'queued') return 'Queued'
  if (!run.resolved.job?.startsWith('projects/')) return 'Running'
  const trainer = trainingStatus(run)
  if (trainer === 'succeeded') {
    const renderer = run.steps?.find((step) => step.role === 'renderer')
    if (renderer?.computeState === 'JOB_STATE_RUNNING') return 'Rendering card'
    if (renderer?.state === 'SUCCEEDED') return 'Finalizing pipeline'
    return 'Training complete'
  }
  if (trainer === 'Compute running') return 'Training'
  if (trainer === 'task active') return 'Trainer task active'
  return trainer.charAt(0).toUpperCase() + trainer.slice(1)
}

export function cancellationDeadline(run: Pick<Run, 'startedAt' | 'resolved'>): string | undefined {
  if (!run.startedAt) return
  const at = Date.parse(run.startedAt) + run.resolved.settings.timeoutSeconds * 1000
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined
}
