import { lazy, Suspense, useState } from 'react'
import type { Model } from '../domain/types'
import { useWorkspace } from './workspace'

const RunEvidence = lazy(() => import('../views/Verification').then(({ RunEvidence }) => ({ default: RunEvidence })))

export function ModelCheck({ model }: { model: Model }) {
  const { db } = useWorkspace()
  const [open, setOpen] = useState(false)
  return (
    <details className="model-check" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Verify this model</summary>
      <p>Replay the saved model on its recorded inputs to check whether it reproduces the original predictions and score.</p>
      {open && (db.mode === 'live' ? (
        <Suspense fallback={<p role="status">Loading model checks…</p>}>
          <RunEvidence model={model} />
        </Suspense>
      ) : <p>Demo scores are simulated. Models with a saved replay record in the live workspace can run this check.</p>)}
    </details>
  )
}
