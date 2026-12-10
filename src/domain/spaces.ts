import { z } from 'zod'
import type { Database, Parameter, SearchSpace, Source, Values } from './types'
import { uid } from './types'

const scalar = z.union([z.string().min(1), z.number().finite(), z.boolean()])
const parametersSchema = z
  .array(
    z.object({
      name: z
        .string()
        .regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, 'Use a parameter identifier such as learning_rate.'),
      description: z.string().default(''),
      type: z.enum(['integer', 'float', 'categorical', 'boolean', 'fixed']),
      min: z.number().optional(),
      max: z.number().optional(),
      step: z.number().optional(),
      log: z.boolean().optional(),
      choices: z.array(scalar).optional(),
      value: scalar.optional(),
    }),
  )
  .min(1, 'Add at least one parameter.')
export function validateParameters(input: unknown): Parameter[] {
  const result = parametersSchema.safeParse(input)
  if (!result.success)
    throw Error(result.error.issues[0].path.join('.') + ' ' + result.error.issues[0].message)
  const seen = new Set<string>()
  for (const p of result.data) {
    const fail = (why: string): never => {
      throw Error(p.name + ' — ' + why)
    }
    if (seen.has(p.name)) fail('parameter names must be unique.')
    seen.add(p.name)
    const numeric = p.type === 'integer' || p.type === 'float'
    if (numeric) {
      if (p.min === undefined || p.max === undefined || p.min >= p.max)
        fail('minimum must be less than maximum.')
      if (p.type === 'integer' && ![p.min, p.max, p.step ?? 1].every(Number.isInteger))
        fail('bounds and step must be whole numbers.')
      if (p.step !== undefined && (p.step <= 0 || p.step > p.max! - p.min!))
        fail('step must be positive and within the range.')
      if (p.log && (p.min! <= 0 || p.step !== undefined))
        fail('log sampling needs positive bounds and no numeric step.')
      if (p.choices || p.value !== undefined) fail('use numeric bounds for a range.')
    } else {
      if (p.min !== undefined || p.max !== undefined || p.step !== undefined || p.log)
        fail('range settings only apply to numeric parameters.')
      if (
        p.type === 'categorical' &&
        (!p.choices?.length || new Set(p.choices).size !== p.choices.length)
      )
        fail('supply at least one choice and remove duplicates.')
      if (p.type === 'fixed' && p.value === undefined) fail('supply a fixed value.')
      if ((p.type !== 'fixed' && p.value !== undefined) || (p.type !== 'categorical' && p.choices))
        fail('the supplied values do not match the selected parameter type.')
    }
  }
  return result.data
}
export const defaultParameters: Parameter[] = [
  {
    name: 'learning_rate',
    type: 'float',
    min: 0.01,
    max: 0.3,
    log: true,
    description: 'Shrinkage applied to each boosting step.',
  },
  {
    name: 'max_depth',
    type: 'integer',
    min: 3,
    max: 9,
    step: 1,
    description: 'Maximum depth of each tree.',
  },
  {
    name: 'n_estimators',
    type: 'integer',
    min: 100,
    max: 600,
    step: 50,
    description: 'Number of boosting rounds.',
  },
  {
    name: 'subsample',
    type: 'float',
    min: 0.6,
    max: 1,
    step: 0.1,
    description: 'Fraction of training rows per tree.',
  },
  {
    name: 'reg_lambda',
    type: 'categorical',
    choices: [0.1, 0.5, 1, 2],
    description: 'L2 regularization weight.',
  },
]
export function saveSpace(
  db: Database,
  projectId: string,
  name: string,
  input: unknown,
  key?: string,
  source: Source = 'Launched here',
) {
  if (!name.trim()) throw Error('Enter a search-space name.')
  const parameters = validateParameters(input),
    group = key || uid('space')
  const version =
    1 +
    Math.max(
      0,
      ...db.spaces.filter((s) => s.key === group && s.projectId === projectId).map((s) => s.version),
    )
  const space: SearchSpace = {
    id: group + '-v' + version,
    projectId,
    key: group,
    name: name.trim(),
    parameters,
    version,
    source,
    archived: false,
    createdAt: Date.now(),
  }
  db.spaces.push(space)
  return space
}
export function sampleFraction(trial: number, dimension: number): number {
  return ((trial * 37 + dimension * 19 + trial * dimension * 7) % 101) / 101
}

export function sampleParameters(parameters: Parameter[], trial: number): Values {
  return Object.fromEntries(
    parameters.map((p, i) => {
      const x = sampleFraction(trial, i)
      if (p.type === 'boolean') return [p.name, x > 0.5]
      if (p.type === 'fixed') return [p.name, p.value!]
      if (p.type === 'categorical') return [p.name, p.choices![Math.floor(x * p.choices!.length)]]
      const lo = p.min!,
        hi = p.max!
      let value = p.log ? Math.exp(Math.log(lo) + x * (Math.log(hi) - Math.log(lo))) : lo + x * (hi - lo)
      if (p.step) value = lo + Math.floor((value - lo) / p.step) * p.step
      return [p.name, p.type === 'integer' ? Math.floor(value) : +value.toFixed(6)]
    }),
  )
}
