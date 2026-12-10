import type { Model } from './types'

/** Mock GCS resolves an immutable manifest generation to fixed object generations. */
export function inspectArtifactManifest(model: Model) {
  const a = model.artifacts
  if (model.artifactManifest || !a.manifest_uri || !a.manifest_generation) return
  const references = {
    model: a.model_uri,
    preprocessing: a.preprocessing_uri,
    input_schema: a.input_schema_uri,
    output_schema: a.output_schema_uri,
    environment: model.runtime.environment_uri,
  }
  if (Object.values(references).some((uri) => !uri)) return
  const generation = BigInt(a.manifest_generation)
  model.artifactManifest = {
    uri: a.manifest_uri,
    generation: a.manifest_generation,
    objects: Object.entries(references).map(([role, uri], index) => ({
      role,
      uri: uri!,
      generation: String(generation > 10n ? generation - BigInt(index + 1) : generation),
    })),
  }
}
