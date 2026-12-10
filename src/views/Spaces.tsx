import { useState } from 'react'
import { Archive, RotateCcw, SlidersHorizontal } from 'lucide-react'
import { useWorkspace } from '../components/workspace'
import {
  Button,
  Checkbox,
  Empty,
  ErrorBox,
  fmtDate,
  PageTitle,
  spaceName,
  TextLink,
  useAction,
} from '../components/ui'
import { byId, type Parameter } from '../domain/types'
import { transaction } from '../domain/store'

export function parameterRange(p: Parameter) {
  if (p.type === 'boolean') return 'true / false'
  if (p.type === 'fixed') return String(p.value)
  if (p.type === 'categorical') return p.choices?.join(', ')
  return p.min + ' – ' + p.max + (p.log ? ' · log' : p.step ? ' · step ' + p.step : '')
}
export function SpacesPage() {
  const { db, p, show } = useWorkspace(),
    [archived, setArchived] = useState(false)
  const spaces = db.spaces.filter((s) => s.projectId === p.id && (archived || !s.archived)).toReversed()
  return (
    <>
      <PageTitle
        title="Search Spaces"
        subtitle="Versioned parameter definitions preserved with earlier experiments."
      />
      <section className="card table-card">
        <div className="card-heading">
          <h2>
            <SlidersHorizontal size={18} />
            Saved versions
          </h2>
          <Checkbox checked={archived} onChange={setArchived}>
            Show Archived
          </Checkbox>
        </div>
        {spaces.length ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Search space</th>
                  <th>Parameters</th>
                  <th>Experiments</th>
                  <th>Source</th>
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                {spaces.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <button className="table-title" onClick={() => show({ type: 'space', id: s.id })}>
                        {spaceName(db, s.id)}
                      </button>
                      {s.archived && <small>Archived</small>}
                    </td>
                    <td>{s.parameters.length}</td>
                    <td>{db.experiments.filter((e) => e.searchSpaceId === s.id).length}</td>
                    <td>{s.source}</td>
                    <td>{fmtDate(s.createdAt, true)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty
            title="No active search spaces"
            message="Archived versions are available through Show Archived."
          />
        )}
      </section>
    </>
  )
}
export function SpaceDetail({ id }: { id: string }) {
  const { db, show, notify } = useWorkspace(),
    space = byId(db.spaces, id),
    used = db.experiments.filter((e) => e.searchSpaceId === id),
    a = useAction()
  return (
    <div className="stack">
      <div className="actions wrap">
        <Button
          icon={space.archived ? RotateCcw : Archive}
          onClick={() =>
            a.run(async () => {
              await transaction((d) => {
                byId(d.spaces, id).archived = !space.archived
              })
              notify(space.archived ? 'Search space restored.' : 'Search space archived.')
            })
          }
        >
          {space.archived ? 'Restore' : 'Archive'}
        </Button>
      </div>
      <ErrorBox text={a.error} />
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Parameter</th>
              <th>Type</th>
              <th>Range or choices</th>
            </tr>
          </thead>
          <tbody>
            {space.parameters.map((p) => (
              <tr key={p.name}>
                <td>
                  <code>{p.name}</code>
                  <small>{p.description}</small>
                </td>
                <td>{p.type}</td>
                <td>{parameterRange(p)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <details>
        <summary>JSON snapshot</summary>
        <pre>{JSON.stringify(space.parameters, null, 2)}</pre>
      </details>
      <section>
        <h3>Experiments using this version</h3>
        {used.length ? (
          <div className="linked-list">
            {used.map((e) => (
              <TextLink key={e.id} onClick={() => show({ type: 'experiment', id: e.id })}>
                {e.name}
              </TextLink>
            ))}
          </div>
        ) : (
          <p className="muted">No historical experiment references this version.</p>
        )}
      </section>
    </div>
  )
}
