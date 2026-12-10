import { useEffect, useState, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'

/** A labelled, copyable command or code example. Works outside the workspace provider. */
export function Snippet({ label, code, children }: { label: string; code: string; children?: ReactNode }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  useEffect(() => {
    if (state === 'idle') return
    const timer = setTimeout(() => setState('idle'), 2500)
    return () => clearTimeout(timer)
  }, [state])
  return (
    <figure className="snippet">
      <figcaption>
        <span>{label}</span>
        <button
          type="button"
          className="snippet-copy"
          aria-label={'Copy ' + label}
          onClick={async () => {
            try {
              if (!navigator.clipboard) throw Error()
              await navigator.clipboard.writeText(code)
              setState('copied')
            } catch {
              setState('failed')
            }
          }}
        >
          {state === 'copied' ? <Check size={14} /> : <Copy size={14} />}
          <span aria-live="polite">
            {state === 'copied' ? 'Copied' : state === 'failed' ? 'Select the text to copy' : 'Copy'}
          </span>
        </button>
      </figcaption>
      {children && <div className="snippet-caption">{children}</div>}
      <pre tabIndex={0} aria-label={label}>
        <code>{code}</code>
      </pre>
    </figure>
  )
}
