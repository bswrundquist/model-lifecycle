import { useWorkspace } from './workspace'
import { decisionKind, decisionPopulation, evidenceLabel } from '../domain/evidence'
import type { Decision } from '../domain/types'
import { fmtDate } from './ui'

export function DecisionPopulation({ decision: d }: { decision: Decision }) {
  const { db } = useWorkspace()
  const { evaluation: e, counts: pop } = decisionPopulation(db, d)
  return (
    <div className="decision-population">
      <strong>
        {evidenceLabel(decisionKind(d))} · {e?.horizon} days · Revision {d.revision}
      </strong>
      <p>
        {fmtDate(d.at)} · {e?.target} ·{' '}
        {pop
          ? [
              pop.first_date + ' – ' + pop.last_date,
              pop.rows.toLocaleString() + ' patient-days',
              pop.patients.toLocaleString() + ' patients',
              pop.positives.toLocaleString() + ' positives',
            ].join(' · ')
          : 'Held-out population counts unavailable'}
      </p>
    </div>
  )
}
