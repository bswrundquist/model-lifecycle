import { activeBinding, inputContract, matchesBinding } from './bindings'
import { resourcesFor } from './cloud'
import { activePolicy, type Database, type Project } from './types'

type TrainingStep = 'register' | 'split' | 'policy' | 'external' | 'publication' | 'review'

export function trainingCapability(db: Database, p: Project, b = activeBinding('dev')) {
  const input = b.horizons[p.id],
    contract = inputContract(p.id, input),
    policy = activePolicy(db, p)
  const evaluation = db.evaluations.find((e) => e.id === policy.evaluationId)
  const assignment = db.assignments.find(
    (a) => a.projectId === p.id && a.id === evaluation?.assignmentId,
  )
  const snapshot = db.datasets.find((d) => d.projectId === p.id && d.id === 'gcs-dataset-' + input?.dataset.sha256)
  const boundSplit = input && snapshot && db.assignments.find(a => a.projectId === p.id &&
    a.datasetId === snapshot.id && a.manifest === input.assignment.uri && a.generation === input.assignment.generation)
  function readiness(): [TrainingStep, string] {
    if (db.mode !== 'live') return ['external', 'Training is available in the live workspace.']
    if (p.kind !== 'Binary classification')
      return ['external', 'Managed training runs binary classification only. Train this ' + p.kind.toLowerCase() +
        ' model in your own pipeline, then use Import pipeline report.']
    if (!input || !matchesBinding(resourcesFor(p, 'dev'), b))
      return ['external', 'Use the external pipeline for this model or cloud mapping, then import its report.']
    if (!contract || p.target !== contract.target || p.horizon !== contract.horizon || p.kind !== 'Binary classification')
      return ['external', 'Managed training requires the binary target and horizon from this project’s bound Dev publication.']
    if (!boundSplit)
      return ['register', 'Register the published dataset and choose its patient-and-time holdout.']
    if (!evaluation)
      return ['split', 'Choose the patient-and-time holdout on the registered Dev snapshot.']
    if (policy.metric !== 'roc_auc' || policy.direction !== 'maximize' || evaluation.scoringId !== 'scoring-v1')
      return ['policy', 'The built-in evaluator requires ROC AUC and scoring-v1 with a maximize policy.']
    if (evaluation.projectId !== p.id || !assignment?.publishedAudit || assignment.id !== boundSplit.id ||
        evaluation.datasetId !== boundSplit.datasetId || evaluation.target !== p.target || evaluation.horizon !== p.horizon)
      return ['split', 'Select the published patient-and-time assignment for this horizon.']
    if (Object.values(assignment.publishedAudit.counts).some(({ positives, rows }) => positives <= 0 || positives >= rows))
      return ['publication', 'Training, validation and holdout each need positive and negative labels for ROC AUC.']
    return ['review', '']
  }
  const [nextStep, reason] = readiness()
  return {
    ready: nextStep === 'review',
    nextStep,
    reason,
    boundSplit: boundSplit?.id,
    boundDataset: snapshot?.id,
    binding: b.revision,
    project: b.project,
    runner: b.runner,
    root: b.root.replace('{model}', p.id),
    region: b.region,
    policy: policy.id,
    revision: p.revision,
    dataset: evaluation?.datasetId,
    split: assignment?.id,
    input: input?.input.sha256,
    assignment,
  }
}
