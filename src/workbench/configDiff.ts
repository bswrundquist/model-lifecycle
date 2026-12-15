import type { Configuration, Settings, State } from '../corporate'

export type Patch = Partial<Configuration>
export const collections = ['models', 'profiles', 'bindings', 'datasets', 'pipelines'] as const

// Keep the stored override distinct from the value it replaces. The server
// still owns validation, the affected-model list and the commit hash.
export function changedFields(state: State, patch: Patch) {
  const result: { field: string; previous: string; next: string }[] = []
  const show = (value: unknown) => {
    if (value === undefined) return 'Not set'
    if (Array.isArray(value) && value.every((item) => typeof item === 'string'))
      return value.join(', ') || 'None'
    return typeof value === 'object' ? JSON.stringify(value) : String(value)
  }
  const isObject = (value: unknown): value is Record<string, unknown> =>
    !Array.isArray(value) && value !== null && typeof value === 'object'
  for (const collection of collections) {
    for (const record of patch[collection] ?? []) {
      const old = state[collection].find((x) => x.id === record.id)
      if (!old) continue
      const describe = (path: string[], value: unknown, proposed: boolean) => {
        if (value !== undefined || path.length !== 2 || path[0] !== 'settings') return show(value)
        const key = path[1] as keyof Settings
        const item = proposed ? record : old
        if ('profile' in item) {
          const profile =
            (proposed && patch.profiles?.find((p) => p.id === item.profile)) ||
            state.profiles.find((p) => p.id === item.profile)
          if (profile && profile.settings[key] !== undefined)
            return show(profile.settings[key]) + ' (from ' + profile.name + ')'
        }
        return state.defaults[key] === undefined
          ? 'Not set'
          : show(state.defaults[key]) + ' (platform default)'
      }
      const visit = (path: string[], left: unknown, right: unknown) => {
        if (isObject(left) || isObject(right)) {
          const a = isObject(left) ? left : {},
            b = isObject(right) ? right : {}
          for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
            visit([...path, key], a[key], b[key])
        } else if (JSON.stringify(left) !== JSON.stringify(right)) {
          result.push({
            field: [collection, record.id, ...path].join(' / '),
            previous: describe(path, left, false),
            next: describe(path, right, true),
          })
        }
      }
      visit([], old, record)
    }
  }
  return result
}
