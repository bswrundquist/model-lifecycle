import { useWorkspace, type Page } from './workspace'

const sections: [Page, string][] = [
  ['models', 'Candidates'],
  ['decisions', 'Decision history'],
  ['versions', 'All saved versions'],
]

export function ModelNavigation() {
  const { page, go } = useWorkspace()
  const current = page === 'challengers' ? 'models' : page
  return (
    <nav className="tabs model-navigation" aria-label="Model views">
      {sections.map(([key, label]) => (
        <button key={key} className={current === key ? 'selected' : ''}
          aria-current={current === key ? 'page' : undefined} onClick={() => go(key)}>
          {label}
        </button>
      ))}
    </nav>
  )
}
