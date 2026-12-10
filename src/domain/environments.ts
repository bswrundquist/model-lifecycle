import type { PromotedData } from './qa'
import type { EnvironmentEvaluation, EnvironmentRun } from './environmentRuns'
import { activeBinding, matchesBinding } from './bindings'
import { resourcesFor, stageName, usesExampleResources } from './cloud'
import { exportHandoff } from './engine'
import {
  byId,
  selectedBy,
  uid,
  type Database,
  type Decision,
  type EnvironmentResources,
  type Project,
} from './types'

export type Destination = 'qa' | 'prod'
/** Result recorded by the retired QA validator. Kept only to display earlier handoffs. */
export interface QaEvidence {
  outcome: 'passed' | 'failed'
  source: 'demo' | 'reported' | 'verified'
  reference: string
  notes: string
  recorded_at: string
}
export interface EnvironmentHandoff {
  id: string
  projectId: string
  stage: Destination
  createdAt: number
  resources: EnvironmentResources
  exampleResources: boolean
  champion: ReturnType<typeof exportHandoff>
  mode?: 'live' | 'demo'
  qaHandoffId?: string
  promotedData?: PromotedData
  /** Training run of the champion's recipe in this environment. */
  environmentRun?: EnvironmentRun
  /** Held-out evaluation of that run's model in this environment, judged by the champion rule. */
  evaluation?: EnvironmentEvaluation
  qaEvidence?: QaEvidence
  /** Reported by the release workflow once it deploys this Prod handoff's model. */
  release?: ReleaseRecord
}

/** A Prod deployment reported back by the release workflow after it verified the handoff. */
export interface ReleaseRecord {
  releasedAt: string
  /** Where the model now serves, such as an endpoint or deployment name. */
  servingRef: string
  releasedBy: string
  mode: 'live' | 'demo'
}

/** Released Prod handoffs for a project, newest release first. */
export function projectReleases(db: Database, projectId: string) {
  return projectHandoffs(db, projectId)
    .filter((h): h is EnvironmentHandoff & { release: ReleaseRecord } => h.stage === 'prod' && Boolean(h.release))
    .sort((a, b) => b.release.releasedAt.localeCompare(a.release.releasedAt))
}

/**
 * The release now serving and the one it replaced. Recording a rollback is not supported yet, so the
 * previous release is shown for reference only.
 */
export function servingRelease(db: Database, projectId: string) {
  const [serving, previous] = projectReleases(db, projectId)
  return { serving, previous }
}

/** Demo only: record a rehearsal release for a Prod handoff that passed. */
export function simulateRelease(db: Database, handoffId: string, at = Date.now()) {
  const handoff = byId(db.environmentHandoffs ?? [], handoffId)
  const releasedAt = new Date(at).toISOString()
  const problem = db.mode !== 'demo' ? 'Live releases are reported by the release workflow.' : releaseProblem(db, handoff, releasedAt)
  if (problem) throw Error(problem)
  handoff.release = {
    releasedAt,
    servingRef: 'demo-prod/' + handoff.projectId + '/r' + handoff.champion.champion_revision,
    releasedBy: 'Demo release',
    mode: 'demo',
  }
  return handoff.release
}

/**
 * Why a Prod handoff cannot be recorded as released at this time, or undefined when it can. Only the
 * project's latest Prod handoff can be released, once it has passed: a newer Prod handoff, even a failed
 * one, blocks an older one. A release cannot predate its Prod evaluation or the
 * project's current release, so release order always matches deployment order.
 */
export function releaseProblem(db: Database, h: EnvironmentHandoff, releasedAt: string): string | undefined {
  if (h.stage !== 'prod') return 'Only a Prod handoff can be released.'
  if (h.evaluation?.outcome !== 'passed') return 'Prod has not passed for this handoff.'
  if (h.release) return 'This handoff is already recorded as released.'
  if (projectHandoffs(db, h.projectId).find((x) => x.stage === 'prod')?.id !== h.id)
    return 'A newer Prod handoff replaced this one. Release the latest Prod handoff.'
  const at = Date.parse(releasedAt)
  if (Number.isNaN(at)) return 'The release time is not a valid date.'
  if (at < Date.parse(h.evaluation.recorded_at))
    return 'The release time is earlier than the Prod evaluation it deploys.'
  const current = servingRelease(db, h.projectId).serving
  if (current && at < Date.parse(current.release.releasedAt))
    return 'The release time is earlier than the release now serving (' + current.release.releasedAt + ').'
}

export function promotionKey(h: Pick<EnvironmentHandoff, 'stage' | 'projectId' | 'qaHandoffId' | 'champion' | 'resources'>) {
  const data = h.champion.training_data
  return JSON.stringify(['promotion', h.projectId, h.stage, h.resources.bucketName,
    h.qaHandoffId ?? '', h.champion.selection.decision_id,
    data.dataset_version_id, data.snapshot_manifest_uri, data.snapshot_manifest_generation,
    data.split_version_id, data.split_manifest_uri, data.split_manifest_generation])
}

/**
 * A project's handoffs, newest first. The order is the server's: it appends each new handoff and places
 * imported ones when it accepts them, so a browser clock never decides which handoff is the latest.
 */
export function projectHandoffs(db: Database, projectId: string) {
  return (db.environmentHandoffs ?? []).filter((r) => r.projectId === projectId).reverse()
}

export function sourceForStage(db: Database, p: Project, stage: Destination) {
  if (stage === 'qa') {
    if (!p.championId) return undefined
    const selected = selectedBy(db, p.championId)
    const measured = (d: Decision) =>
      !d.historical &&
      d.evidence?.challenger.measurement?.proof &&
      (!d.previousChampionId || d.evidence.incumbent?.measurement?.proof)
    const decision =
      db.mode === 'demo' || (selected && measured(selected))
        ? selected
        : db.decisions.findLast(
            (d) =>
              d.projectId === p.id &&
              d.championId === p.championId &&
              d.revision === p.revision &&
              measured(d),
          )
    return decision
      ? { decisionId: decision.id, modelId: decision.championId, qaId: undefined }
      : undefined
  }
  const qa = projectHandoffs(db, p.id).find((r) => r.stage === 'qa')
  if (qa?.evaluation?.outcome !== 'passed') return undefined
  if (db.mode !== 'demo' && (qa.mode !== 'live' || !matchesBinding(qa.resources, activeBinding('qa'))))
    return undefined
  return {
    decisionId: qa.champion.selection.decision_id,
    modelId: qa.champion.model_version_id,
    qaId: qa.id,
  }
}

export function mappingProblem(r: EnvironmentResources) {
  if (!r.pipelineProjectId || !r.region) return 'Set the Vertex AI Pipelines project and region.'
  if (!r.bucketProjectId || !r.bucketName) return 'Set the data bucket and its owning project.'
  if (!r.artifactProjectId || !r.artifactBucket)
    return 'Set the model artifact bucket and its owning project.'
  if (
    Boolean(r.bigQueryProjectId) !== Boolean(r.bigQueryDataset) ||
    (r.bigQueryJobProjectId && !r.bigQueryDataset)
  )
    return 'Set both the BigQuery dataset and its owning project when using BigQuery.'
  return ''
}

export function destinationProblem(mode: Database['mode'], stage: Destination, resources: EnvironmentResources) {
  const incomplete = mappingProblem(resources)
  if (incomplete) return incomplete
  if (mode !== 'demo' && !matchesBinding(resources, activeBinding(stage)))
    return 'Configure the registered destination for live handoffs.'
  return ''
}

export function sameMapping(a: EnvironmentResources, b: EnvironmentResources) {
  return (Object.keys(a) as (keyof EnvironmentResources)[]).every((key) => a[key] === b[key])
}

export function prepareEnvironmentHandoff(
  db: Database,
  input: {
    projectId: string
    stage: Destination
    decisionId: string
    promotedData?: PromotedData
    qaId?: string
    resources: EnvironmentResources
  },
  at = Date.now(),
) {
  const { projectId, stage } = input
  const p = byId(db.projects, projectId)
  const source = sourceForStage(db, p, stage)
  if (!source || source.decisionId !== input.decisionId || source.qaId !== input.qaId)
    throw Error(
      'The source revision changed or QA has not passed. Review the release path and retry.',
    )
  const resources = resourcesFor(p, stage)
  if (!sameMapping(resources, input.resources))
    throw Error('The destination configuration changed. Review the updated resources and retry.')
  const problem = destinationProblem(db.mode, stage, resources)
  if (problem) throw Error(problem)
  const last = projectHandoffs(db, p.id).find((r) => r.stage === stage)
  if (
    last?.champion.selection.decision_id === source.decisionId &&
    last.qaHandoffId === source.qaId &&
    last.evaluation?.outcome !== 'failed' &&
    (db.mode === 'demo' || !!last.promotedData) &&
    sameMapping(last.resources, resources)
  )
    return last
  const qa = source.qaId ? byId(db.environmentHandoffs ?? [], source.qaId) : undefined
  const champion = qa
    ? structuredClone(qa.champion)
    : exportHandoff(db, source.modelId, at, source.decisionId)
  if (!champion.artifacts.manifest_uri || !champion.artifacts.manifest_generation)
    throw Error('A versioned source artifact manifest is required before preparing a handoff.')
  if (db.mode !== 'demo' && !input.promotedData)
    throw Error('Promote the frozen snapshot and split before preparing this handoff.')
  const handoff: EnvironmentHandoff = {
    id: uid('handoff'),
    mode: db.mode ?? 'live',
    projectId,
    stage,
    createdAt: at,
    champion,
    resources,
    ...(input.promotedData && { promotedData: input.promotedData }),
    exampleResources: usesExampleResources(p, stage),
    ...(qa && { qaHandoffId: qa.id }),
  }
  ;(db.environmentHandoffs ??= []).push(handoff)
  return handoff
}

export function destinationFor(r: EnvironmentHandoff) {
  const resources = r.resources
  if (r.mode === 'demo')
    return {
      vertex: { project_id: 'demo-' + r.stage, region: 'local' },
      input_data: { project_id: 'demo-' + r.stage, bucket_uri: 'demo://' + r.stage + '/data' },
      artifact_store: {
        project_id: 'demo-' + r.stage,
        planned_prefix:
          'demo://' + r.stage + '/releases/' + r.projectId + '/r' + r.champion.champion_revision + '/',
      },
      bigquery: {
        dataset_project_id: 'demo-' + r.stage,
        dataset_id: 'model_lifecycle',
        job_project_id: 'demo-' + r.stage,
      },
    }
  return {
    vertex: { project_id: resources.pipelineProjectId, region: resources.region },
    input_data: { project_id: resources.bucketProjectId, bucket_uri: 'gs://' + resources.bucketName, ...(r.promotedData && { promoted_data: r.promotedData }) },
    artifact_store: {
      project_id: resources.artifactProjectId,
      planned_prefix:
        'gs://' +
        resources.artifactBucket +
        '/releases/' +
        encodeURIComponent(r.projectId) +
        '/r' +
        r.champion.champion_revision +
        '/' +
        r.stage +
        '/',
    },
    ...(resources.bigQueryDataset && {
      bigquery: {
        dataset_project_id: resources.bigQueryProjectId,
        dataset_id: resources.bigQueryDataset,
        ...(resources.bigQueryJobProjectId && { job_project_id: resources.bigQueryJobProjectId }),
      },
    }),
  }
}

function runExport(r: EnvironmentHandoff) {
  const run = r.environmentRun,
    e = r.evaluation
  return {
    ...(run && {
      training_run: {
        run: run.run,
        submitted_at: run.submittedAt,
        recipe: run.recipe,
        parameters: run.parameters,
        ...(run.recipeNote && { note: run.recipeNote }),
      },
    }),
    ...(e && {
      evaluation: {
        outcome: e.outcome,
        reason: e.reason,
        metric: e.metric,
        model_version_id: e.measurement.modelVersion,
        score: e.measurement.score,
        rows: e.measurement.rows,
        dataset_version_id: e.measurement.datasetId,
        split_version_id: e.measurement.splitId,
        ...(e.measurement.proof && {
          bundle: e.measurement.proof.artifact,
          report: e.measurement.proof.report,
        }),
        dev_score: e.dev.score,
        ...(e.incumbent && { incumbent: e.incumbent }),
        recorded_at: e.recorded_at,
      },
    }),
  }
}

export function environmentExport(db: Database, projectId: string, id: string) {
  const r = byId(projectHandoffs(db, projectId), id)
  const qa = r.qaHandoffId ? byId(projectHandoffs(db, projectId), r.qaHandoffId) : undefined
  return {
    schema_version: r.mode === 'live' ? '3.0' : '1.0',
    ...(r.mode && { mode: r.mode }),
    kind: 'environment_handoff',
    handoff_id: r.id,
    prepared_at: new Date(r.createdAt).toISOString(),
    environment: r.stage,
    ...(r.exampleResources && { example_resources: true }),
    champion: r.champion,
    destination: destinationFor(r),
    ...runExport(r),
    ...(qa && {
      qa: {
        handoff_id: qa.id,
        destination: destinationFor(qa),
        ...(qa.exampleResources && { example_resources: true }),
        ...runExport(qa),
      },
    }),
  }
}

export function handoffStatus(r: EnvironmentHandoff, db: Database) {
  const env = stageName[r.stage]
  if (r.release) {
    const day = new Date(r.release.releasedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
    return servingRelease(db, r.projectId).serving?.id === r.id ? 'Serving since ' + day : 'Released ' + day + ' · replaced'
  }
  if (r.evaluation) return env + ' ' + r.evaluation.outcome
  if (r.environmentRun) return 'Training in ' + env
  if (r.qaEvidence) return 'Awaiting ' + env + ' run · earlier check ' + r.qaEvidence.outcome
  return 'Awaiting ' + env + ' run'
}
