import { supportsScoring } from '../domain/pipelines'
import { trainingCapability } from '../domain/preflight'
import { pendingChallengers } from '../domain/releases'
import { activePolicy, selectedBy, type Database, type Project } from '../domain/types'
import { useWorkspace, type Page, type Panel } from './workspace'
import { Button } from './ui'

function nextAction(db: Database, p: Project): { label: string; page: Page; panel?: Panel } {
  const policy = activePolicy(db, p)
  if (db.mode === 'demo') {
    return policy.evaluationId
      ? { label: 'Submit Challenger', page: 'challengers', panel: { type: 'submit' } }
      : { label: 'Register dataset', page: 'data', panel: { type: 'register' } }
  }
  const capability = trainingCapability(db, p)
  const candidate = pendingChallengers(db, p.id)[0]
  if (candidate) {
    const ready =
      candidate.vertexSource &&
      capability.ready &&
      supportsScoring(candidate.family) &&
      candidate.training?.assignmentId === capability.split
    return {
      label: ready ? 'Review candidate for evaluation' : 'Review pending challenger',
      page: 'challengers',
      panel: { type: 'release', id: candidate.id },
    }
  }
  const champion = p.championId && selectedBy(db, p.championId)
  if (champion)
    return {
      label: 'Inspect champion decision',
      page: 'decisions',
      panel: { type: 'decision', id: champion.id },
    }
  switch (capability.nextStep) {
    case 'external': return { label: 'Import pipeline report', page: 'challengers', panel: { type: 'submit' } }
    case 'publication':
    case 'register': return { label: 'Prepare data', page: 'data' }
    case 'split': return { label: 'Define patient holdout', page: 'data',
      panel: { type: 'split', datasetId: capability.boundDataset, assignmentId: capability.boundSplit } }
    case 'policy': return { label: 'Review evaluation policy', page: 'settings' }
    case 'review': return { label: 'Review split and train in Dev', page: 'training' }
  }
}

export function ModelAction({ project }: { project?: Project }) {
  const { db, p, show, go } = useWorkspace()
  const { label, page, panel } = nextAction(db, project ?? p)
  return (
    <Button
      variant={project ? 'text' : 'primary'}
      onClick={() => {
        if (project) go(page, project.id, panel)
        else if (panel) show(panel)
        else go(page)
      }}
    >
      {label}
    </Button>
  )
}
