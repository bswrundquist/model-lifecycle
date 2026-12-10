import hospitalizationAuc from '../../infra/hospitalization-auc-specs.json' with { type: 'json' }
import registry from '../../infra/stage-bindings.json' with { type: 'json' }
import { inputContract, type StageBinding } from './bindings'
import { approvedFor } from './equivalence'
import type { Database, Decision, EvaluationJob, Model } from './types'
import type { HeldOutResult } from './vertex'

export interface ObjectPin {
  uri: string
  generation: string
  sha256: string
}
export interface MeasurementProof {
  report: ObjectPin
  scoringSpec: ObjectPin
  artifact: ObjectPin
  objects: Record<string, ObjectPin>
  populationSha256: string
  modelProject: string
  target: string
  horizon: number
  evaluatorRun?: string
  producer: string
  run: string
}
export type EvidenceKind = 'measured' | 'simulated' | 'legacy-unverified'
export interface SelectionEvidence {
  kind: EvidenceKind
  modelId: string
  modelVersion: string
  score: number
  evaluationId: string
  metric: string
  measurement?: HeldOutResult
}
export const evidenceLabel = (kind?: EvidenceKind) =>
  kind === 'measured' ? 'Measured' : kind === 'simulated' ? 'Simulated' : 'Legacy unverified'

export function validPin(pin?: ObjectPin): boolean {
  return (
    !!pin &&
    /^gs:\/\/[^/\s]+\/[^\s]+$/.test(pin.uri) &&
    /^[1-9]\d*$/.test(pin.generation) &&
    /^[0-9a-f]{64}$/.test(pin.sha256)
  )
}

export function validProof(model: Model, result: HeldOutResult): boolean {
  const v = result.proof
  if (
    !v ||
    (!model.vertexSource && !v.evaluatorRun) ||
    v.run !== (model.vertexSource?.run ?? model.provenance.pipeline_run_ref) ||
    v.modelProject !== model.projectId ||
    v.target !== model.target ||
    v.horizon !== model.horizon ||
    !v.producer ||
    !/^[a-f0-9]{64}$/.test(v.populationSha256) ||
    ![v.report, v.scoringSpec, v.artifact].every(validPin) ||
    v.artifact.uri !== model.artifacts.manifest_uri ||
    v.artifact.generation !== model.artifacts.manifest_generation
  )
    return false
  const uris = {
    model: model.artifacts.model_uri,
    preprocessing: model.artifacts.preprocessing_uri,
    environment: model.runtime.environment_uri,
    input_schema: model.artifacts.input_schema_uri,
    output_schema: model.artifacts.output_schema_uri,
  }
  return Object.entries(uris).every(
    ([role, uri]) => validPin(v.objects?.[role]) && v.objects[role].uri === uri,
  )
}

export function side(job: EvaluationJob, model: Model): SelectionEvidence {
  return {
    kind: job.evidenceKind ?? 'legacy-unverified',
    modelId: model.id,
    modelVersion: model.pipelineVersion ?? model.id,
    score: job.score!,
    evaluationId: job.evaluationId,
    metric: job.metric,
    ...(job.measurement && { measurement: structuredClone(job.measurement) }),
  }
}

function approvedAdapterPair(result: HeldOutResult, otherSpec: string): boolean {
  const proof = result.proof
  if (!proof || result.metric !== 'roc_auc' || result.scoringId !== 'scoring-v1') return false
  const bindings: StageBinding[] = Object.values({ ...registry.archive, ...registry.bindings })
  return bindings.some(binding => {
    const input = binding.horizons[proof.modelProject]
    const contract = inputContract(proof.modelProject, input)
    if (binding.stage !== 'dev' || !contract || contract.target !== proof.target || contract.horizon !== proof.horizon ||
        result.datasetId !== 'gcs-dataset-' + input.dataset.sha256 ||
        result.splitId !== 'gcs-split-' + input.assignment.uri.split('/').at(-2)) return false
    // Historical hospitalization publications predate explicit target and scorer metadata.
    const pair = input.scoringSpecs ?? (input.target === undefined ? hospitalizationAuc : undefined)
    return !!pair && (
      (proof.scoringSpec.sha256 === pair.centroid && otherSpec === pair.probability) ||
      (proof.scoringSpec.sha256 === pair.probability && otherSpec === pair.centroid)
    )
  })
}
export function comparable(a: HeldOutResult, b: HeldOutResult): boolean {
  return (
    !!a.proof &&
    !!b.proof &&
    a.proof.modelProject === b.proof.modelProject &&
    a.proof.target === b.proof.target &&
    a.proof.horizon === b.proof.horizon &&
    a.rows === b.rows &&
    (approvedFor(a, b.datasetId, b.splitId) || approvedFor(b, a.datasetId, a.splitId)) &&
    a.metric === b.metric &&
    a.scoringId === b.scoringId &&
    (a.proof.scoringSpec.sha256 === b.proof.scoringSpec.sha256 ||
      (approvedAdapterPair(a, b.proof.scoringSpec.sha256) && approvedAdapterPair(b, a.proof.scoringSpec.sha256))) &&
    a.proof.populationSha256 === b.proof.populationSha256
  )
}

export function decisionKind(d: Decision): EvidenceKind {
  const e = d.evidence
  return e && (!e.incumbent || e.incumbent.kind === e.challenger.kind)
    ? e.challenger.kind
    : 'legacy-unverified'
}

export function decisionPopulation(db: Database, decision: Decision) {
  const evaluation = db.evaluations.find(
    (e) => e.id === decision.evaluationId && e.projectId === decision.projectId,
  )
  const assignment = db.assignments.find(
    (a) => a.id === evaluation?.assignmentId && a.projectId === decision.projectId,
  )
  return { evaluation, counts: assignment?.publishedAudit?.counts.held_out_evaluation }
}
