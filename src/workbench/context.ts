import { createContext, useContext } from 'react'
import type { Binding, Command, Model, Profile, Run, State } from '../corporate'
import type { Route, Scope } from './navigation'

interface WorkbenchContext {
  state: State
  route: Route
  scope: Scope
  model?: Model
  profile?: Profile
  binding?: Binding
  refresh: () => Promise<void>
  command: (command: Command) => Promise<Run>
}
export const Context = createContext<WorkbenchContext | null>(null)
export function useBoard() {
  const context = useContext(Context)
  if (!context) throw Error('Open this view from the model workbench.')
  return context
}
