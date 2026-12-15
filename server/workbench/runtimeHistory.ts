import type { Resolved, Run, RuntimeHistory } from '../../src/corporate'

// Execution duration includes preparation and rendering, excluding time queued
// for a regional slot. The deadline is enforced by the coordinator. Changing only
// that deadline or a cost label should not erase otherwise comparable history.
export const historyReadLimit = 100
const sampleLimit = 12

function matches(run: Run, request: Resolved) {
  const prev = run.resolved
  if (
    run.model !== request.model.id ||
    run.environment !== request.profile.id ||
    run.execution !== 'succeeded' ||
    run.ingestion !== 'verified' ||
    !prev?.settings ||
    !prev.pipeline ||
    !prev.template?.sha256 ||
    !prev.configSha256 ||
    !prev.dataset?.manifestSha256 ||
    !prev.split?.id
  )
    return false
  return (
    prev.template.cache === false &&
    prev.template.sha256 === request.template.sha256 &&
    prev.configSha256 === request.configSha256 &&
    prev.pipeline.commit === request.pipeline.commit &&
    prev.pipeline.entryPoint === request.pipeline.entryPoint &&
    prev.pipeline.adapter === request.pipeline.adapter &&
    prev.dataset.manifestSha256 === request.dataset.manifestSha256 &&
    prev.dataset.fingerprint === request.dataset.fingerprint &&
    prev.split.id === request.split.id &&
    (
      [
        'project',
        'region',
        'runner',
        'budget',
        'cpu',
        'memory',
        'featureSet',
        'network',
        'encryptionKey',
      ] as const
    ).every((k) => prev.settings[k] === request.settings[k])
  )
}

function duration(seconds: number) {
  const whole = Math.round(seconds)
  if (whole < 1) return 'under 1 second'
  const minutes = Math.floor(whole / 60)
  const remainder = whole % 60
  return [minutes ? minutes + ' min' : '', remainder ? remainder + ' s' : ''].filter(Boolean).join(' ')
}

export function runtimeAdvice(
  request: Resolved,
  records: Run[],
): {
  recommendation?: string
  runtimeHistory?: RuntimeHistory
} {
  const samples = records
    .flatMap((run) => {
      if (!run.startedAt || !run.finishedAt || !matches(run, request)) return []
      const durationMs = Date.parse(run.finishedAt) - Date.parse(run.startedAt)
      if (!Number.isFinite(durationMs) || durationMs <= 0) return []
      return [{ runId: run.id, finishedAt: run.finishedAt, durationMs }]
    })
    .sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt) || a.runId.localeCompare(b.runId))
    .slice(0, sampleLimit)
  if (!samples.length) return {}
  const times = samples.map((s) => s.durationMs).sort((a, b) => a - b)
  const mid = Math.floor(times.length / 2)
  const medianMs = times.length % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2
  const seconds = medianMs / 1000
  const limit = request.settings.timeoutSeconds
  const suggested = Math.min(86400, Math.ceil(seconds * 1.5))
  const nearLimit = seconds > 0.8 * limit
  const suggestion = nearLimit && suggested > limit ? suggested : undefined
  const observed =
    samples.length === 1
      ? 'One matching run took ' + duration(seconds) + '.'
      : 'Median time across ' + samples.length + ' matching runs was ' + duration(seconds) + '.'
  const advice = suggestion
    ? 'Consider increasing the worker deadline from ' + limit + ' s to ' + suggestion + ' s.'
    : nearLimit
      ? 'This is close to the maximum worker deadline. Review the resource profile.'
      : 'No deadline change suggested.'
  return {
    recommendation: observed + ' ' + advice,
    runtimeHistory: {
      samples,
      medianMs,
      recordsChecked: records.length,
      suggestedTimeoutSeconds: suggestion,
    },
  }
}
