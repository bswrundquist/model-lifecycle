import { ArrowLeft, Plus } from 'lucide-react'
import { Button } from './ui'
import { familyPath } from '../domain/families'
import { useWorkspace } from './workspace'

export function FamilyLink({ family }: { family: string }) {
  return (
    <a className="family-parent" href={familyPath(family)}>
      <ArrowLeft size={15} aria-hidden="true" />
      <span>Back to {family} family</span>
    </a>
  )
}

export function FamilyNavigation() {
  const { db, p, go, page, show } = useWorkspace()
  if (!p.family || !p.outcome) return null
  const members = db.projects.filter((project) => project.family === p.family)
  const outcomes = [...new Set(members.map((project) => project.outcome))]
  const variants = members
    .filter((project) => project.outcome === p.outcome)
    .sort((a, b) => a.horizon - b.horizon)
  return (
    <section className="family-navigation" aria-label="Prediction question">
      <FamilyLink family={p.family} />
      <label>
        Outcome
        <select
          value={p.outcome}
          onChange={(event) => {
            const options = members
              .filter((project) => project.outcome === event.target.value)
              .sort((a, b) => a.horizon - b.horizon)
            go(page, (options.find((project) => project.horizon === p.horizon) ?? options[0]).id)
          }}
        >
          {outcomes.map((outcome) => (
            <option key={outcome}>{outcome}</option>
          ))}
        </select>
      </label>
      <div role="group" aria-label="Prediction horizon" className="family-horizons">
        {variants.map((project) => (
          <button
            key={project.id}
            aria-pressed={project.id === p.id}
            onClick={() => {
              go(page, project.id)
              requestAnimationFrame(() =>
                document
                  .querySelector<HTMLButtonElement>('.family-horizons [aria-pressed="true"]')
                  ?.focus(),
              )
            }}
          >
            {project.horizon} days
          </button>
        ))}
      </div>
      <Button small icon={Plus} onClick={() => show({ type: 'project', family: p.family })}>
        Add outcome or horizon
      </Button>
    </section>
  )
}
