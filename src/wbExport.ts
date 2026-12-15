import { metricNames } from './workbenchMetrics'
import type { Resolved, Run } from './corporate'

export function executionManifest(resolved: Resolved, run?: Run) {
  return {
    job: resolved.job,
    hash: resolved.hash,
    config: resolved.config,
    template: resolved.template,
    labels: resolved.labels,
    configUri: resolved.configUri,
    configSha256: resolved.configSha256,
    jobState: run?.jobState,
    steps: run?.steps,
    observedAt: run?.observedAt,
    ...(run?.runtimeHistory ? { runtimeHistory: run.runtimeHistory, recommendation: run.recommendation } : {}),
  }
}

// Shared by authorized machine downloads and the browser. Keep the
// operator's recorded basis and the original runtime metadata together.
export function runEvidence(r: Run) {
  const v = r.receipt
  return {
    run: r,
    requested: r.request,
    resolved: r.resolved,
    receipt: v,
    handoff: r.handoff,
    execution: executionManifest(r.resolved, r),
    comparison: r.decision && {
      ...r.decision,
      basis: v?.basis,
      candidate: v?.selectedModel,
      configHash: r.resolved.hash,
    },
    metrics: v && {
      metrics: v.metrics,
      internal: v.internal,
      internalName: v.internalName,
      dummy: v.dummy,
      internalPolicy: v.internalPolicy,
      undefinedReasons: v.undefinedReasons ?? {},
      definitions: Object.fromEntries(
        Object.keys(v.metrics ?? {}).map((key) => [key, metricNames[key] ?? null]),
      ),
      basis: v.basis,
      runtime: v.runtime,
      uncertainty: v.uncertainty,
    },
    runtime: v && {
      runtime: v.runtime,
      selectedModel: v.selectedModel,
      trials: v.trials,
      trialSummary: v.trialSummary,
      internalPolicy: v.internalPolicy,
    },
    evaluation: v && {
      dataset: v.dataset ?? r.resolved.dataset,
      split: v.split ?? r.resolved.split,
      basis: v.basis,
    },
    lineage: {
      ...r.request,
      request: r.request,
      sourceLineage: r.resolved.sourceLineage,
      destination: r.environment,
      destinationModel: v?.selectedModel,
      operationId: r.operationId,
      attempt: r.attempt,
      configHash: r.resolved.hash,
    },
    approvals: { approvals: r.approvals, accepted: r.accepted, pendingGate: r.pendingGate },
    artifacts: v?.artifacts && [...v.artifacts, ...(r.priorRepairs ?? []), ...(r.repair ? [r.repair] : [])],
  }
}

export function evidence(type: string, id: string, value: unknown) {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    schemaVersion: 1,
    exportType: type,
    id,
    createdAt: new Date().toISOString(),
    provenance: { producer: 'model-lifecycle', revision: record.revision ?? record.hash ?? null },
    value,
  }
}
