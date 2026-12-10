import { servingRelease } from './environments'
import { championInputs, type ModelInputMonitoring } from './sourceData'
import type { Database, Project } from './types'

/**
 * The model whose inputs a project monitors: the Prod-trained model of its serving release, or its Dev
 * champion before any release. A Prod retrain reruns the champion's recipe on the same feature contract,
 * so both read their features from the champion's training dataset.
 */
export function monitoredModel(db: Database, project: Project) {
  const { serving } = servingRelease(db, project.id)
  const championId = serving?.champion.model_version_id ?? project.championId
  if (!championId) return undefined
  const champion = db.models.find((m) => m.id === championId)
  const datasetId = champion?.training?.datasetId
  const features = datasetId ? db.datasets.find((d) => d.id === datasetId)?.published?.features : undefined
  return {
    serving: Boolean(serving),
    revision: serving?.champion.champion_revision ?? project.revision,
    /** The deployed Prod-trained model version, or the Dev champion's name before a release. */
    label: serving?.evaluation?.measurement.modelVersion ?? champion?.name ?? championId,
    championName: champion?.name ?? championId,
    features,
  }
}

/**
 * The project's own input features and their status in the latest checked month, judged only on features
 * the model uses. stale is true when the latest feed month could not be checked, because its look-back
 * window has a missing month: the findings then describe month, an earlier one.
 */
export function modelInputStatus(report: ModelInputMonitoring, features: string[] | undefined, feedMonth?: string) {
  const rows = championInputs(report, features)
  const latest = (state: string) => rows.filter((f) => f.values.at(-1)?.status === state).map((f) => f.label)
  const drifted = latest('drift'),
    watch = latest('watch')
  const status = drifted.length ? ('drift' as const) : watch.length ? ('watch' as const) : ('stable' as const)
  const month = report.summary.month
  return { rows, drifted, watch, status, month, stale: Boolean(feedMonth && feedMonth !== month) }
}
