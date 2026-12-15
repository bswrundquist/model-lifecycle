import type { RuntimeHistory as History } from '../corporate'
import { href, type Scope } from './navigation'
import { date, short, Value } from './primitives'

export function RuntimeHistory({ history, scope }: { history: History; scope: Scope }) {
  return (
    <details className="wb-runtime-history">
      <summary>How this timing was calculated</summary>
      <p>
        The review checked {history.recordsChecked} {history.recordsChecked === 1 ? 'record' : 'records'} for
        this model and environment. It used up to 12 verified runs with matching data, split, training
        configuration, pipeline, project, region and compute. Elapsed time includes job preparation and
        rendering. Waiting for a shared slot is excluded.
      </p>
      {history.suggestedTimeoutSeconds && (
        <p>
          Median runtime exceeded 80% of the deadline. The suggestion adds 50% to the median, up to 24 hours.
          This suggestion leaves the trial budget unchanged.
        </p>
      )}
      <ul>
        {history.samples.map((sample) => (
          <li key={sample.runId}>
            <a
              href={href('run', { model: scope.model, environment: scope.environment, id: sample.runId })}
              title={sample.runId}
            >
              {short(sample.runId)}
            </a>
            {' · '}
            {date(sample.finishedAt)}
            {' · '}
            <Value label="elapsed seconds" value={sample.durationMs / 1000} /> s
          </li>
        ))}
      </ul>
    </details>
  )
}
