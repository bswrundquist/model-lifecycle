import { Link2 } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { recordPath, recordRoutes, type RecordPanel } from './recordLinks'
import { Button, useCopy } from './ui'
import { useWorkspace } from './workspace'

export function RecordLink({
  record,
  projectId,
  className = 'inline-link',
  children,
}: {
  record: RecordPanel
  projectId?: string
  className?: string
  children: ReactNode
}) {
  const { p, page, go, show } = useWorkspace()
  const owner = projectId ?? p.id
  return (
    <a
      className={className}
      href={recordPath(owner, record)}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return
        event.preventDefault()
        if (owner === p.id && page !== 'family' && page !== 'projects') show(record)
        else go(recordRoutes[record.type].page, owner, record)
      }}
    >
      {children}
    </a>
  )
}

export function CopyRecordLink({ record }: { record: RecordPanel }) {
  const { p } = useWorkspace()
  const copy = useCopy()
  const [manual, setManual] = useState(false)
  const url = new URL(recordPath(p.id, record), location.href).href
  const label = recordRoutes[record.type].name + ' link'
  return (
    <div className="record-share">
      <Button
        small
        icon={Link2}
        onClick={async () => {
          try {
            await copy(url, label)
            setManual(false)
          } catch {
            setManual(true)
          }
        }}
      >
        Copy link
      </Button>
      {manual && (
        <input
          autoFocus
          readOnly
          aria-label={label + ' to copy'}
          value={url}
          onFocus={(event) => event.currentTarget.select()}
        />
      )}
    </div>
  )
}
