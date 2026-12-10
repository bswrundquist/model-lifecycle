import { activatePatientHoldout, registerReceipt } from '../src/domain/published'
import { activePolicy, byId, type Database, type Project } from '../src/domain/types'

export function registerTrainingFixture(db: Database, project: Project, receipt: unknown) {
  const dataset = registerReceipt(db, project, receipt)
  if (!activePolicy(db, project).evaluationId) {
    const split = db.assignments.find((assignment) => {
      if (assignment.datasetId !== dataset.id) return false
      const config = byId(db.definitions, assignment.definitionId).config
      return config.strategy === 'registered' && config.method === 'patient_time'
    })
    if (split) activatePatientHoldout(db, project, split.id, project.policyId)
  }
  return dataset
}
