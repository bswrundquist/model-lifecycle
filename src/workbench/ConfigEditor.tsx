import { useEffect, useRef, useState } from 'react'
import { Check, ListChecks } from 'lucide-react'
import { Button, Field, useAction } from '../components/ui'
import type { Preview, State } from '../corporate'
import { request } from './api'
import { useBoard } from './context'
import { Dialog, JsonDetails, Notice } from './primitives'

import { changedFields, collections, type Patch } from './configDiff'
type Collection = (typeof collections)[number]
export const configOnly = (state: State): Patch =>
  Object.fromEntries(collections.map((key) => [key, state[key]]))
function unpack(text: string): Patch {
  const doc = JSON.parse(text)
  const value = doc?.exportType === 'configuration' && doc.schemaVersion === 1 ? doc.value : doc
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !Object.keys(value).length ||
    Object.keys(value).some((key) => !collections.includes(key as Collection))
  ) {
    throw Error(
      'Choose editable configuration JSON. Run history, approvals and issued handoffs cannot overwrite authoritative records.',
    )
  }
  return value
}

export function ConfigEditor({
  initial,
  close,
  onSave,
  previewNow,
  back,
}: {
  initial: Patch
  close: () => void
  onSave?: () => void
  previewNow?: boolean
  back?: () => void
}) {
  const { state, refresh } = useBoard()
  const [text, setText] = useState(JSON.stringify(initial, null, 2))
  const [review, setReview] = useState<{ config: Patch; preview: Preview }>()
  const action = useAction()
  const update = (value: string) => {
    setText(value)
    setReview(undefined)
    action.setError('')
  }
  const [waiting, setWaiting] = useState(!!previewNow)
  const started = useRef(false)
  useEffect(() => {
    if (previewNow && !started.current) {
      started.current = true
      void action
        .run(async () => {
          const preview = await request<Preview>('preview', { config: initial })
          setReview({ config: initial, preview })
        })
        .finally(() => setWaiting(false))
    }
  }, [previewNow, initial])
  if (waiting)
    return (
      <Dialog wide title="Checking configuration" close={close}>
        <p role="status">Checking revisions, resource references and affected models…</p>
      </Dialog>
    )
  const diff = review && changedFields(state, review.config)
  return (
    <Dialog
      title={review ? 'Review configuration changes' : 'Edit or import configuration'}
      close={close}
      wide
    >
      {review ? (
        <>
          <Notice tone={review.preview.unresolved.length ? 'warn' : 'info'}>
            {review.preview.changes.length} {review.preview.changes.length === 1 ? 'change' : 'changes'} ·
            Affected models · {review.preview.affected.join(', ') || 'None'}
            <p>New revisions apply to future requests. Completed runs keep their original pins.</p>
          </Notice>
          {review.preview.unresolved.map((item, index) => (
            <Notice tone="bad" key={index}>
              {item}
            </Notice>
          ))}
          {review.preview.changes.length > 0 && (
            <ul className="wb-list">
              {review.preview.changes.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          )}
          {!!diff?.length && (
            <div className="wb-table">
              <table className="wb-config-diff">
                <thead>
                  <tr>
                    <th>Changed field</th>
                    <th>Current value</th>
                    <th>Proposed value</th>
                  </tr>
                </thead>
                <tbody>
                  {diff.map((item) => (
                    <tr key={item.field}>
                      <th scope="row">{item.field}</th>
                      <td data-column="Current value">{item.previous}</td>
                      <td data-column="Proposed value">{item.next}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <JsonDetails title="Proposed records" value={review.config} />
          <div className="wb-actions wb-end wb-dialog-actions">
            {back && (
              <Button disabled={action.busy} onClick={back}>
                Back to policy
              </Button>
            )}
            <Button onClick={() => setReview(undefined)} disabled={action.busy}>
              {back ? 'Edit JSON' : 'Back to editor'}
            </Button>
            <Button
              variant="primary"
              icon={Check}
              disabled={action.busy || !!review.preview.unresolved.length || !review.preview.changes.length}
              onClick={() =>
                void action.run(async () => {
                  await request('import?ack=1', { config: review.config, hash: review.preview.hash })
                  await refresh()
                  close()
                  onSave?.()
                })
              }
            >
              {action.busy ? 'Saving…' : 'Apply changes'}
            </Button>
          </div>
        </>
      ) : (
        <>
          <p>
            Include only the records to add or update. Use revision 0 for new IDs and the exported revision
            for updates. Use registered secret references only.
          </p>
          <Field label="Configuration file">
            <input
              disabled={action.busy}
              type="file"
              accept=".json,application/json"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0]
                if (file)
                  void action.run(async () => {
                    if (file.size > 2_000_000) throw Error('Choose a configuration file smaller than 2 MB.')
                    update(JSON.stringify(unpack(await file.text()), null, 2))
                  })
              }}
            />
          </Field>
          <Field label="Configuration JSON">
            <textarea
              className="wb-code"
              value={text}
              spellCheck={false}
              rows={15}
              disabled={action.busy}
              onChange={(e) => update(e.target.value)}
            />
          </Field>
          <div className="wb-actions wb-end wb-dialog-actions">
            {back && (
              <Button disabled={action.busy} onClick={back}>
                Return to form draft
              </Button>
            )}
            <Button
              variant="primary"
              icon={ListChecks}
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  const config = unpack(text)
                  const preview = await request<Preview>('preview', { config })
                  setReview({ config, preview })
                })
              }
            >
              {action.busy ? 'Checking…' : 'Preview changes'}
            </Button>
          </div>
        </>
      )}
      {action.error && <Notice tone="bad">{action.error}</Notice>}
    </Dialog>
  )
}
