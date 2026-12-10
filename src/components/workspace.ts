import { createContext, useContext } from 'react'
import type { Database, Environment, Project } from '../domain/types'
import type { ChallengerExample } from '../domain/releases'
import type { RecordPanel } from './recordLinks'
export type DataTab = 'Datasets' | 'Saved splits' | 'Evaluation versions'
export type Page =
  | 'verification'
  | 'overview'
  | 'pipelines'
  | 'training'
  | 'experiments'
  | 'models'
  | 'versions'
  | 'challengers'
  | 'environments'
  | 'decisions'
  | 'data'
  | 'spaces'
  | 'settings'
  | 'source'
  | 'projects'
  | 'family'
export type Panel =
  | { type: 'submit'; example?: ChallengerExample; modelId?: string }
  | RecordPanel
  | { type: 'import'; key: string }
  | { type: 'project'; family?: string }
  | { type: 'scenarios' | 'activity' | 'history' | 'editProjectNames' }
  | { type: 'evaluation'; assignmentId?: string }
  | { type: 'register'; parentId?: string; splitDatasetId?: string; create?: boolean }
  | { type: 'split'; datasetId?: string; assignmentId?: string }
  | {
      type:
        | 'experiment'
        | 'trial'
        | 'model'
        | 'dataset'
        | 'space'
        | 'evaluationInfo'
        | 'handoff'
      id: string
    }
  | { type: 'compare'; ids: string[]; decisionId?: string }
export interface Workspace {
  db: Database
  p: Project
  page: Page
  resourceStage: Environment
  chooseResources: (stage: Environment) => void
  go: (page: Page, projectId?: string, panel?: Panel) => void
  show: (panel: Panel) => void
  replace: (panel: Panel) => void
  close: () => void
  notify: (message: string) => void
}
export const WorkspaceContext = createContext<Workspace | null>(null)
export function useWorkspace() {
  const ctx = useContext(WorkspaceContext)
  if (!ctx) throw Error('Workspace unavailable.')
  return ctx
}
export const pageNames: Record<Page, string> = {
  overview: 'Overview',
  pipelines: 'Pipelines',
  training: 'Training & runs',
  verification: 'Model verification',
  challengers: 'Models',
  decisions: 'Decision history',
  environments: 'Promotion',
  experiments: 'Experiments',
  models: 'Models',
  versions: 'All saved versions',
  data: 'Data',
  spaces: 'Search Spaces',
  settings: 'Project Settings',
  source: 'Source Data',
  projects: 'All Projects',
  family: 'Family overview',
}

export function navigationSection(page: Page): Page {
  switch (page) {
    case 'training':
    case 'experiments':
    case 'spaces':
      return 'pipelines'
    case 'challengers':
    case 'versions':
    case 'verification':
    case 'decisions':
      return 'models'
    default:
      return page
  }
}
