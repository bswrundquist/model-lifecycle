import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Check, CircleAlert, Copy, Download, Info, X, type LucideIcon } from 'lucide-react'
import { Button, downloadJson } from '../components/ui'
import { request } from './api'

export type Tone = 'good' | 'warn' | 'bad' | 'info' | 'neutral'

export function Badge({ children, tone = 'neutral', icon: Icon }: {
  children: ReactNode; tone?: Tone; icon?: LucideIcon
}) {
  return <span className={'wb-badge wb-' + tone}>
    {Icon && <Icon size={13} aria-hidden="true" />}{children}
  </span>
}

export function Notice({ children, tone = 'info' }: { children: ReactNode; tone?: Tone }) {
  const Icon = tone === 'good' ? Check : tone === 'info' ? Info : CircleAlert
  return <div className={'wb-notice wb-' + tone} role={tone === 'bad' ? 'alert' : undefined}>
    <Icon size={17} aria-hidden="true" /><div>{children}</div>
  </div>
}

export function Panel({ title, children, aside, className = '', icon: Icon }: {
  title?: ReactNode; children: ReactNode; aside?: ReactNode; className?: string; icon?: LucideIcon
}) {
  return <section className={'wb-panel ' + className}>
    {(title || aside) && <div className="wb-panel-header">
      <h2>{Icon && <Icon size={18} aria-hidden="true" />}{title}</h2>{aside}
    </div>}
    {children}
  </section>
}

export function Dialog({ title, children, close, wide = false }: {
  title: string; children: ReactNode; close: () => void; wide?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useLayoutEffect(() => {
    const node = ref.current!
    node.showModal()
    return () => node.close()
  }, [])
  return <dialog ref={ref} className={'wb-dialog' + (wide ? ' wb-wide' : '')} aria-labelledby={id}
    onCancel={event => { event.preventDefault(); close() }}>
    <div className="wb-panel-header">
      <h2 id={id}>{title}</h2>
      <button className="icon-btn" type="button" aria-label="Close dialog" onClick={close}><X size={18} /></button>
    </div>
    <div className="wb-pad wb-stack">{children}</div>
  </dialog>
}

export function CopyValue({ value, label, text, beforeCopy }: { value: string; label: string; text?: string; beforeCopy?: () => Promise<boolean> }) {
  const [copied, setCopied] = useState(false)
  const [fallback, setFallback] = useState(false)
  const timeout = useRef<number>(undefined)
  useLayoutEffect(() => () => clearTimeout(timeout.current), [])
  async function copy() {
    if (beforeCopy && !(await beforeCopy())) return
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      clearTimeout(timeout.current)
      timeout.current = window.setTimeout(() => setCopied(false), 2100)
    } catch { setFallback(true) }
  }
  const Icon = copied ? Check : Copy
  const title = text || 'Copy ' + label
  return <>
    <button type="button" className={(text ? 'btn small secondary' : 'wb-copy') + (copied ? ' wb-copied' : '')}
      aria-label={title} title={copied ? 'Copied' : title} onClick={copy}>
      <Icon size={14} aria-hidden="true" />
      {text && (copied ? 'Copied' : text)}
      <span className="sr-only" role="status">{copied && 'Copied ' + label}</span>
    </button>
    {fallback && <Dialog title={'Copy ' + label} close={() => setFallback(false)}>
      <p>Clipboard access is unavailable. Select the value below and use your device’s copy command.</p>
      <textarea ref={node => { node?.select() }} readOnly aria-label={label} rows={value.length > 250 ? 10 : 3}
        value={value} className="wb-code" onFocus={event => event.currentTarget.select()} />
    </Dialog>}
  </>
}

/** Present the complete value on demand while keeping small table cells legible. */
export function Value({ value, label, display, mono = true }: {
  value: string | number | null | undefined; label: string; display?: ReactNode; mono?: boolean
}) {
  if (value == null || value === '') return <span className="wb-muted">Unreported</span>
  return <span className="wb-value">
    <bdi title={String(value)} className={mono ? 'wb-code' : ''}>{display ?? String(value)}</bdi>
    <CopyValue label={label} value={String(value)} />
  </span>
}

export function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return <dl className="wb-facts">
    {rows.map(([key, value]) => <div key={key}>
      <dt>{key}</dt><dd>{value ?? 'Unreported'}</dd>
    </div>)}
  </dl>
}

export function JsonActions({ filename, value }: { filename: string; value: unknown }) {
  const json = JSON.stringify(value, null, 2)
  const [error, setError] = useState('')
  const authorize = async (action: 'copy' | 'download') => {
    const doc = value as { id: string; exportType: string; runId?: string; value?: Record<string, unknown> }
    const type = doc.exportType
    const records = type === 'configuration' ? Object.entries(doc.value ?? {}).flatMap(([collection, values]) =>
      Array.isArray(values) ? values.map(({id, revision}) => ({collection, id, revision})) : []) : undefined
    const publication = type === 'source-manifest' ? doc.value?.dataset as {model: string;environment: string;revision: number} : undefined
    const feed = type === 'monthly-report' ? doc.value?.registration as {model:string;environment:string;sha256:string} : undefined
    const scope = feed ? {model:feed.model,environment:feed.environment,sha256:feed.sha256} : publication ? { model: publication.model, environment: publication.environment, revision: publication.revision }
      : type === 'catalog-event' ? { model: doc.value?.model ?? undefined, environment: doc.value?.environment ?? undefined } : {}
    try {
      setError('')
      await request('export', { type, action, id: doc.runId ?? doc.id, records, ...scope })
      return true
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not authorize this export.')
      return false
    }
  }
  return <div className="wb-actions">
    <CopyValue value={json} text="Copy JSON" label="JSON" beforeCopy={() => authorize('copy')} />
    <Button small icon={Download} onClick={async () => { if (await authorize('download')) downloadJson(json, filename) }}>Download JSON</Button>
    {error && <Notice tone="bad">{error}</Notice>}
  </div>
}

export function JsonDetails({ title, filename, value }: { title: string; filename?: string; value: unknown }) {
  return <details className="wb-json">
    <summary>{title}</summary>
    {filename && <JsonActions filename={filename} value={value} />}
    <pre tabIndex={0}>{JSON.stringify(value, null, 2)}</pre>
  </details>
}

export const readable = (text: string) => text.replaceAll('_', ' ').replace(/^[a-z]/, c => c.toUpperCase())
export const short = (id: string) => id.length > 24 ? id.slice(0, 9) + '…' + id.slice(-8) : id
const dateFormat = new Intl.DateTimeFormat('en-US', {
  year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  second: '2-digit', timeZone: 'UTC', hourCycle: 'h23',
})
export const date = (value?: string | number | null) =>
  value && Number.isFinite(new Date(value).getTime()) ? dateFormat.format(new Date(value)) + ' UTC' : 'Unreported'
export function metric(value?: number | string | null, signed = false) {
  if (value === '' || value == null || !Number.isFinite(Number(value))) return '—'
  const number = Number(value)
  const formatted = number !== 0 && Math.abs(number) < 0.0001 ? number.toExponential(2) : number.toFixed(4)
  return signed && number > 0 ? '+' + formatted : formatted
}
