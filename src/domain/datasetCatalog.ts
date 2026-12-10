import type { Dataset } from './types'

// Older snapshots already carry their immutable manifest and parent references.
export function datasetKey(snapshot: Dataset, all: Dataset[]): string {
  if (snapshot.datasetKey) return snapshot.datasetKey
  if (snapshot.published) return snapshot.uri
  const parent = snapshot.parentId && all.find((d) => d.id === snapshot.parentId)
  return parent ? datasetKey(parent, all) : snapshot.id
}

export function definitionContract(d: Dataset) {
  return JSON.stringify([
    d.target, d.patientColumn, d.timeColumn, d.published?.targetDefinition,
    d.published?.features, d.schema.map((c) => [c.name, c.type, c.role]).sort(),
  ])
}

export function definitionVersion(d: Dataset, all: Dataset[]): number {
  if (d.definitionVersion) return d.definitionVersion
  const parent = d.parentId && all.find((s) => s.id === d.parentId)
  if (!parent) return 1
  return definitionVersion(parent, all) + Number(definitionContract(d) !== definitionContract(parent))
}

export function snapshotLabel(d: Dataset) {
  return d.start + ' – ' + d.end + ' · ' + d.id.replace(/^gcs-dataset-/, '').slice(-8)
}
