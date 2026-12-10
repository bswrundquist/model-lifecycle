import { Copy } from 'lucide-react'
import { Button, ErrorBox, useAction, useCopy } from './ui'

const attributes = JSON.stringify({
  eventType: 'OBJECT_FINALIZE',
  bucketId: 'ml-lifecycle-dev-pipeline-runs',
  objectId: 'training-results/v1/example-fit/results.json',
  objectGeneration: '1796586014428007',
}, null, 2)

export function TrainingResultExample() {
  const action = useAction()
  const copy = useCopy()
  return (
    <details className="card stack">
      <summary>How training results reach this app (for platform engineers)</summary>
      <p>
        After fitting, Vertex writes the model bundle and then <code>results.json</code>.
        Cloud Storage publishes an object-finalize event to Pub/Sub. A Cloud Run Job verifies
        the uploaded generation, scores the pinned validation split, and saves the receipt used by
        Pipeline runs.
      </p>
      <div className="toolbar">
        <a href="/contracts/training-result-v1.example.json" download>Download example results.json</a>
        <a href="/contracts/training-result-v1.schema.json" download>Download schema</a>
      </div>
      <h3>Example Pub/Sub attributes</h3>
      <pre tabIndex={0} aria-label="Example Pub/Sub attributes">{attributes}</pre>
      <Button icon={Copy} onClick={() => action.run(() => copy(attributes, 'Event attributes'))}>
        Copy attributes
      </Button>
      <ErrorBox text={action.error} />
    </details>
  )
}
