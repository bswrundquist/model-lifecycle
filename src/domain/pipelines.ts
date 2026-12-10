import { z } from 'zod'
import type { HorizonInput } from './bindings'
import type { VertexSource } from './vertex'
import type { trainingCapability } from './preflight'

export const families = ['nearest-centroid', 'random-forest', 'xgboost', 'catboost'] as const
export type RecipeFamily = (typeof families)[number]
export const familyNames: Record<RecipeFamily, string> = {
  'random-forest': 'Random Forest',
  catboost: 'CatBoost',
  xgboost: 'XGBoost',
  'nearest-centroid': 'Nearest centroid',
}

/** Display name for a model's algorithm: known recipe IDs get their proper name, anything else is shown as given. */
export const familyLabel = (family: string): string =>
  (familyNames as Record<string, string>)[family] ?? family

export function recipeName(recipe: RecipeIdentity): string {
  const family = familyNames[recipe.family]
  return recipe.owner === 'Model Lifecycle' && recipe.name === `Hospitalization ${family}`
    ? family
    : recipe.name
}
export const supportsScoring = (family: string): boolean =>
  families.some((value) => value === family)
const label = z.string().trim().min(1).max(100)
export const registrationSchema = z.strictObject({
  name: label,
  owner: label,
  version: label,
  template: z.string().max(512),
  family: z.enum(families),
  projects: z.array(label).min(1).max(50),
  targets: z.array(label).min(1),
  horizons: z.array(z.number().int().positive()).min(1),
  inputContract: label,
  scorer: label,
})
export type Registration = z.infer<typeof registrationSchema>
export interface RecipeIdentity {
  id: string
  name: string
  version: string
  family: RecipeFamily
  template: string
  digest: string
  owner: string
  source: 'Built-in' | 'Artifact Registry'
}
export interface TemplateVersion extends RecipeIdentity, Registration {
  binding: string
}
export interface CatalogEntry extends TemplateVersion {
  status: 'enabled' | 'draft' | 'retired' | 'incompatible'
  reason: string
  qualification?: {
    parameters?: Record<string, number>
    run: string
    error?: string
    source?: VertexSource
  }
}
export interface PipelineCatalog {
  entries: CatalogEntry[]
  assignmentRevision: number
  defaultId: string | null
  reservations?: TrainingRequest[]
}
export type PipelineCapability = ReturnType<typeof trainingCapability> & PipelineCatalog
export const reviewSchema = z.strictObject({
  project: label,
  binding: label,
  input: z.string().regex(/^[0-9a-f]{64}$/),
  policy: label,
  revision: z.coerce.number().int().nonnegative(),
  dataset: label,
  split: label,
})
export type ReviewedSplit = z.infer<typeof reviewSchema>
export const trainSchema = reviewSchema.extend({
  id: z
    .string()
    .regex(/^ml-ui-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  version: label,
})
export type TrainingRequest = z.infer<typeof trainSchema>
export type LaunchPurpose = 'train' | 'qualification' | 'trial'
export interface LaunchReceipt {
  request: TrainingRequest
  recipe: RecipeIdentity
  kind: LaunchPurpose
  pins: HorizonInput
  target: string
  horizon: number
  cloudProject: string
  region: string
  runner: string
  root: string
  run: string
  parameters: Record<string, number>
  experiment?: string
  /** QA and Prod reruns of a champion's recipe. Absent for Dev launches. */
  stage?: 'qa' | 'prod'
  handoff?: string
}
export interface LaunchRecord {
  receipt: LaunchReceipt
  state: 'reserved' | 'submitted' | 'running' | 'failed' | 'completed'
  output: 'pending' | 'verified' | 'attention'
  error?: string
}
export function reviewedSplit(
  capability: ReturnType<typeof trainingCapability>,
  project: string,
): ReviewedSplit {
  return reviewSchema.parse({
    project,
    binding: capability.binding,
    input: capability.input,
    policy: capability.policy,
    revision: capability.revision,
    dataset: capability.dataset,
    split: capability.split,
  })
}
export function recipeIdentity(v: TemplateVersion): RecipeIdentity {
  const { id, name, version, owner, source, family, template, digest } = v
  return { id, name, version, owner, source, family, template, digest }
}
