import { useEffect, useState } from 'react'
import { Network } from 'lucide-react'
import { Button, Empty, ErrorBox, PageTitle } from '../components/ui'
import { pipelineRequest } from '../components/usePipelineCatalog'
import { useWorkspace } from '../components/workspace'
import { TrainingPipelines } from './TrainingPipelines'

interface RepositoryCatalog {
  revision: string
  entries: { id: string; url: string }[]
}

export function PipelineLibrary() {
  const { db, p } = useWorkspace()
  const base = '#/' + encodeURIComponent(p.id)
  const [catalog, setCatalog] = useState<RepositoryCatalog>()
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    pipelineRequest<RepositoryCatalog>('/api/pipeline-repository', undefined, 'GET', controller.signal)
      .then(result => {
        if (!Array.isArray(result.entries)) throw Error('The pipeline catalog is unavailable.')
        if (!controller.signal.aborted) setCatalog(result)
      })
      .catch(err => { if (!controller.signal.aborted) setError(err.message) })
    return () => controller.abort()
  }, [attempt])
  return (
    <>
      <PageTitle title="Pipelines" subtitle={p.name + ' · Training and pipeline configuration'}>
        <a className="btn secondary" href={base + '/experiments'}>{db.mode === 'demo' ? 'Experiments' : 'Explorations'}</a>
        <a className="btn primary" href={base + '/pipelines/train'}>{db.mode === 'demo' ? 'Rehearse training' : 'Training & runs'}</a>
      </PageTitle>
      <TrainingPipelines key={p.id} />
      <section className="card pipeline-library" aria-labelledby="available-pipelines">
        <div className="card-heading">
          <div><h2 id="available-pipelines">Repository definitions</h2>
            <p>Browse pipeline source code. To run a team template in Dev, register its published version and qualify it for this project.</p></div>
          <a className="text-link" href="https://github.com/bswrundquist/vertex-ai-pipelines">Source repository</a>
        </div>
        {error ? <div className="pipeline-message"><ErrorBox text={error} /><Button small onClick={() => retry(n => n + 1)}>Retry catalog</Button></div>
          : !catalog ? <p className="pipeline-message" role="status">Reading repository…</p>
          : !catalog.entries.length ? <Empty title="No pipeline definitions found" message="Add pipeline.py or config.yaml under pipelines/&lt;name&gt;/ in the source repository." />
          : <ul className="pipeline-list">{catalog.entries.map(entry =>
            <li key={entry.id} className="pipeline-entry">
              <Network size={20} aria-hidden="true" />
              <div><h3><a href={entry.url}>{entry.id.replaceAll('_', ' ')}</a></h3>
                <small>pipelines/{entry.id} · {catalog.revision.slice(0, 8)}</small></div>
            </li>
          )}</ul>}
      </section>
    </>
  )
}
