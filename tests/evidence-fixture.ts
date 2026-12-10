import type { ChallengerReport } from '../src/domain/releases'
import type { MeasurementProof } from '../src/domain/evidence'
export function proofFor(r: ChallengerReport, run = r.pipeline_run_ref): MeasurementProof {
  const pin = (uri: string, generation = '1') => ({ uri, generation, sha256: 'a'.repeat(64) })
  return {
    modelProject: r.project_id,
    run,
    producer: 'test-evaluator',
    target: r.training_data!.target,
    horizon: r.training_data!.prediction_horizon_days,
    populationSha256: 'b'.repeat(64),
    report: pin('gs://test-evidence/reports/' + r.model_version_id),
    scoringSpec: pin('gs://test-evidence/spec'),
    artifact: pin(r.artifacts.manifest_uri, r.artifacts.manifest_generation),
    objects: {
      model: pin(r.artifacts.model_uri),
      preprocessing: pin(r.artifacts.preprocessing_uri),
      environment: pin(r.runtime.environment_uri),
      input_schema: pin(r.artifacts.input_schema_uri),
      output_schema: pin(r.artifacts.output_schema_uri),
    },
  }
}
