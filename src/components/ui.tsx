import { definitionVersion, snapshotLabel } from '../domain/datasetCatalog'
import {
  cloneElement,
  isValidElement,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type ButtonHTMLAttributes,
} from 'react'
import {
  Activity,
  Archive,
  Ban,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronLeft,
  CircleAlert,
  Clock3,
  Crown,
  FlaskConical,
  Info,
  LoaderCircle,
  Pause,
  Search,
  ShieldCheck,
  Star,
  X,
  type LucideIcon,
} from 'lucide-react'
import type { Database, Decision, Project, Experiment } from '../domain/types'
import { byId, scoreText, trialsOf } from '../domain/types'
import { useWorkspace } from './workspace'

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  icon?: LucideIcon
  variant?: 'primary' | 'secondary' | 'text' | 'danger' | 'soft'
  small?: boolean
}
export function Button({
  icon: Icon,
  variant = 'secondary',
  small = false,
  className = '',
  children,
  type = 'button',
  ...props
}: ButtonProps) {
  return (
    <button type={type} className={'btn ' + variant + (small ? ' small ' : ' ') + className} {...props}>
      {Icon && <Icon size={small ? 14 : 16} aria-hidden="true" />}
      {children}
    </button>
  )
}
const statusMap: Record<string, [LucideIcon, string]> = {
  'Project Champion': [Crown, 'navy'],
  'Current Champion': [Crown, 'navy'],
  'Previous Champion': [ShieldCheck, 'slate'],
  'Experiment Winner': [Star, 'blue'],
  Challenger: [FlaskConical, 'blue'],
  'Champion updated': [CheckCheck, 'green'],
  'Champion retained': [ShieldCheck, 'slate'],
  'Evaluating challenger': [Activity, 'blue'],
  'Awaiting comparable results': [Clock3, 'amber'],
  completed: [CheckCircle2, 'green'],
  running: [LoaderCircle, 'blue'],
  queued: [Clock3, 'slate'],
  pruned: [Pause, 'amber'],
  failed: [CircleAlert, 'red'],
  blocked: [CircleAlert, 'amber'],
  cancelled: [Ban, 'slate'],
  Archived: [Archive, 'slate'],
  'No eligible winner': [Info, 'amber'],
}
export function Badge({ value }: { value: string }) {
  const [Icon, tone] = statusMap[value] || [Info, 'slate']
  return (
    <span className={'badge ' + tone}>
      <Icon size={12} aria-hidden="true" />
      {value.charAt(0).toUpperCase() + value.slice(1)}
    </span>
  )
}
export function PageTitle({
  title,
  subtitle,
  children,
}: {
  title: string
  subtitle?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="page-title">
      <div>
        <h1>{title}</h1>
        {subtitle && <p>{subtitle}</p>}
      </div>
      {children && <div className="actions">{children}</div>}
    </div>
  )
}
export function Empty({
  title,
  message,
  children,
  icon: Icon = FlaskConical,
}: {
  title: string
  message?: string
  children?: ReactNode
  icon?: LucideIcon
}) {
  return (
    <div className="empty">
      <span className="empty-icon">
        <Icon size={24} />
      </span>
      <h3>{title}</h3>
      {message && <p>{message}</p>}
      {children}
    </div>
  )
}
export function Tabs<T extends string>({
  items,
  value,
  onChange,
}: {
  items: readonly T[]
  value: T
  onChange: (value: T) => void
}) {
  return (
    <div className="tabs" aria-label="Sections">
      {items.map((t) => (
        <button
          key={t}
          type="button"
          aria-pressed={t === value}
          className={t === value ? 'selected' : ''}
          onClick={() => onChange(t)}
        >
          {t}
        </button>
      ))}
    </div>
  )
}
export function Field({ label, help, children }: { label: string; help?: string; children: ReactNode }) {
  const id = useId()
  const control = isValidElement<{ id?: string; 'aria-describedby'?: string }>(children)
    ? cloneElement(children, { id, 'aria-describedby':
        [children.props['aria-describedby'], help && id + '-help'].filter(Boolean).join(' ') || undefined })
    : children
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {control}
      {help && <small id={id + '-help'}>{help}</small>}
    </div>
  )
}
export function ErrorBox({ text }: { text?: string }) {
  return text ? (
    <div role="alert" className="callout error">
      <CircleAlert size={17} />
      <span>{text}</span>
    </div>
  ) : null
}
export function SearchBox({
  value,
  set,
  placeholder,
}: {
  value: string
  set: (s: string) => void
  placeholder: string
}) {
  return (
    <label className="searchbox">
      <Search size={16} />
      <input
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(e) => set(e.target.value)}
      />
    </label>
  )
}
export function KeyValues({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="key-values">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v ?? 'Unreported'}</dd>
        </div>
      ))}
    </dl>
  )
}
export const fmtDate = (ts: number, year = false) =>
  new Date(ts).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(year ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  })
export const fmtTime = (ts: number) =>
  new Date(ts).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) +
  ' UTC'
export const duration = (s: number) =>
  s >= 60 ? Math.floor(s / 60) + 'm ' + Math.floor(s % 60) + 's' : Math.floor(s) + 's'
export const evName = (db: Database, id: string) => {
  if (!id) return 'Not configured'
  const ev = db.evaluations.find((e) => e.id === id)
  return ev ? 'Holdout v' + ev.version : 'Unreported'
}
export const dsName = (db: Database, id: string) => {
  const d = db.datasets.find((e) => e.id === id)
  return d ? d.name + ' · Definition v' + definitionVersion(d, db.datasets) + ' · ' + snapshotLabel(d) : 'Unregistered'
}
export const splitName = (db: Database, id: string) => {
  const d = db.assignments.find((e) => e.id === id)
  return d ? d.name + ' · v' + d.version : 'Unregistered'
}
export const spaceName = (db: Database, id: string) => {
  const s = db.spaces.find((e) => e.id === id)
  return s ? s.name + ' · v' + s.version : 'Unreported'
}
export const metricScore = (n: number, metric: string) => scoreText(n, metric === 'rmse' ? 1 : 3)
export const selectionScore = new Intl.NumberFormat(undefined, {
  minimumSignificantDigits: 4,
  maximumSignificantDigits: 4,
}).format
export const latestDecisions = (db: Database, p: Project) =>
  db.decisions.filter((d) => d.projectId === p.id).sort((a, b) => b.at - a.at)
export function decisionDelta(d: Decision) {
  return d.improvement === null
    ? 'First champion'
    : (d.improvement > 0 ? '+' : '') + metricScore(d.improvement, d.policy.metric)
}
export function progress(db: Database, e: Experiment) {
  const trials = trialsOf(db, e.id),
    done = trials.filter((t) => t.state !== 'queued' && t.state !== 'running').length
  return {
    done,
    total: trials.length,
    percent: Math.round((100 * done) / Math.max(1, trials.length)),
    completed: trials.filter((t) => t.state === 'completed').length,
  }
}
export function Meter({ value, label }: { value: number; label: string }) {
  return (
    <div
      className="meter"
      role="progressbar"
      aria-label={label}
      aria-valuenow={value}
      aria-valuemax={100}
      aria-valuemin={0}
    >
      <i style={{ width: value + '%' }} />
    </div>
  )
}
export function TextLink({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button className="inline-link" onClick={onClick}>
      {children}
    </button>
  )
}
export function focusCloudSettings() {
  requestAnimationFrame(() => {
    const main = document.getElementById('main-content')
    if (!main) return
    function focusSection() {
      const section = main?.querySelector<HTMLElement>('#cloud-project-settings')
      section?.focus()
      return !!section
    }
    if (focusSection()) return
    // Navigation focuses main before the lazy settings page mounts.
    const observer = new MutationObserver(() => {
      if (!main.isConnected || document.activeElement !== main || focusSection()) {
        observer.disconnect()
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
  })
}

export function Overlay({
  title,
  parentLink,
  eyebrow,
  wide,
  modal,
  headerAction,
  onBack,
  onClose,
  children,
}: {
  title: string
  parentLink?: ReactNode
  eyebrow?: string
  wide?: boolean
  modal?: boolean
  headerAction?: ReactNode
  onBack?: () => void
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null),
    header = useId(),
    closeRef = useRef(onClose)
  closeRef.current = onClose
  useLayoutEffect(() => {
    const prior = document.activeElement,
      scroll = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const container = ref.current
    container?.focus()
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeRef.current()
      }
      if (event.key !== 'Tab' || !container) return
      const focusable = [
        ...container.querySelectorAll<HTMLElement>(
          'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]',
        ),
      ].filter((el) => el.offsetParent !== null)
      const first = focusable[0],
        last = focusable[focusable.length - 1]
      if (event.shiftKey && (document.activeElement === first || document.activeElement === container)) {
        event.preventDefault()
        last?.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first?.focus()
      }
    }
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('keydown', key)
      document.body.style.overflow = scroll
      if (prior instanceof HTMLElement && prior.isConnected && prior !== document.body) prior.focus()
      else document.getElementById('main-content')?.focus()
    }
  }, [])
  return (
    <div
      className={'scrim ' + (modal ? 'modal-scrim' : '')}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        tabIndex={-1}
        ref={ref}
        className={(modal ? 'modal' : 'drawer') + (wide ? ' wide' : '')}
        role="dialog"
        aria-modal="true"
        aria-labelledby={header}
      >
        <div className="panel-top">
          <div>
            {parentLink}
            {eyebrow && <div className="panel-eyebrow">{eyebrow}</div>}
            <h2 id={header}>{title}</h2>
          </div>
          <div className="actions">
            {headerAction}
            {onBack && (
              <button className="icon-btn" aria-label="Back to previous detail" onClick={onBack}>
                <ChevronLeft size={19} />
              </button>
            )}
            <button className="icon-btn" aria-label="Close dialog" onClick={onClose}>
              <X size={19} />
            </button>
          </div>
        </div>
        <div className="panel-body">{children}</div>
      </div>
    </div>
  )
}
export function useAction() {
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  async function run(fn: () => Promise<void> | void) {
    setError('')
    setBusy(true)
    try {
      await fn()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The action failed. Try again.')
    } finally {
      setBusy(false)
    }
  }
  return { error, busy, run, setError }
}
export function downloadJson(json: string, filename: string) {
  downloadBlob(new Blob([json + '\n'], { type: 'application/json' }), filename)
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function useCopy() {
  const { notify } = useWorkspace()
  return async (value: string, label: string) => {
    try {
      if (!navigator.clipboard) throw Error()
      await navigator.clipboard.writeText(value)
      notify(label + ' copied to clipboard.')
    } catch {
      throw Error('Clipboard access failed. Select and copy the displayed value, or download the JSON.')
    }
  }
}
export function ArtifactPath({ value }: { value?: string }) {
  return <code className="path">{value || 'Unreported'}</code>
}
export function IconTile({ icon: Icon, tone = 'navy' }: { icon: LucideIcon; tone?: string }) {
  return (
    <span className={'icon-tile ' + tone}>
      <Icon size={18} strokeWidth={1.7} />
    </span>
  )
}
export function Checkbox({
  checked,
  onChange,
  children,
}: {
  checked: boolean
  onChange: (v: boolean) => void
  children: ReactNode
}) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {children}
    </label>
  )
}
export function Note({ children, success }: { children: ReactNode; success?: boolean }) {
  const Icon = success ? Check : Info
  return (
    <div className={'callout ' + (success ? 'success' : '')}>
      <Icon size={17} />
      <span>{children}</span>
    </div>
  )
}
export const modelName = (db: Database, id: string | null) =>
  id ? byId(db.models, id).name : 'No champion'
