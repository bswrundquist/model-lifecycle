import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpRight, Boxes, ChartNoAxesCombined, Database, Folder, Search, Workflow } from 'lucide-react'
import { useBoard } from './context'
import { Dialog } from './primitives'
import { findRecords } from './searchIndex'

const icons = { Model: Boxes, Run: ChartNoAxesCombined, Dataset: Database, Pipeline: Workflow, Page: Folder }

function Results({ close }: { close: () => void }) {
  const { state, scope } = useBoard()
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const results = findRecords(state, scope, query)
  const selected = Math.min(cursor, results.length - 1)
  const listId = useId()
  const input = useRef<HTMLInputElement>(null)
  const active = selected < 0 ? undefined : listId + '-' + selected
  useLayoutEffect(() => {
    input.current?.focus()
  }, [])
  useLayoutEffect(() => {
    if (active) document.getElementById(active)?.scrollIntoView({ block: 'nearest' })
  }, [active])
  function choose(url: string) {
    close()
    location.hash = url
  }
  return (
    <Dialog title="Find in workbench" close={close}>
      <input
        ref={input}
        type="search"
        role="combobox"
        aria-label="Find in workbench"
        aria-controls={listId}
        aria-expanded="true"
        aria-autocomplete="list"
        aria-activedescendant={active}
        placeholder="Search models, datasets, pipelines, run or job IDs"
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value)
          setCursor(0)
        }}
        onKeyDown={(e) => {
          if (!results.length || e.nativeEvent.isComposing) return
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            setCursor((selected + (e.key === 'ArrowUp' ? -1 : 1) + results.length) % results.length)
          } else if (e.key === 'Enter') {
            e.preventDefault()
            choose(results[selected].url)
          }
        }}
      />
      <div role="listbox" id={listId} aria-label="Search results" className="wb-find-results">
        {results.map((r, i) => {
          const Icon = icons[r.kind]
          return (
            <div
              key={r.url}
              role="option"
              id={listId + '-' + i}
              aria-selected={i === selected}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(r.url)}
            >
              <Icon aria-hidden size={18} />
              <span>
                <strong>{r.title}</strong>
                <small>{r.context}</small>
              </span>
              <small>{r.kind}</small>
              <ArrowUpRight aria-hidden size={14} />
            </div>
          )
        })}
      </div>
      <p role="status" className="wb-caption">
        {!results.length
          ? 'No matching records. Try a model name, target or full identifier.'
          : !query
            ? 'Search all records you can access. Use ↑ and ↓ to select, Enter to open.'
            : results.length === 20
              ? 'Showing the first 20 matches. Type more to narrow the results.'
              : results.length +
                ' ' +
                (results.length === 1 ? 'match' : 'matches') +
                ' across your workbench.'}
      </p>
    </Dialog>
  )
}

export function Find() {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key.toLowerCase() === 'k' &&
        !e.altKey &&
        !e.shiftKey &&
        !document.querySelector('dialog[open]')
      ) {
        e.preventDefault()
        setOpen(true)
      }
    }
    const close = () => setOpen(false)
    window.addEventListener('keydown', key)
    window.addEventListener('hashchange', close)
    return () => {
      window.removeEventListener('keydown', key)
      window.removeEventListener('hashchange', close)
    }
  }, [])
  return (
    <>
      <button
        type="button"
        className="wb-find"
        aria-label="Find in workbench"
        aria-keyshortcuts="Meta+k Control+k"
        title="Find a model, dataset, pipeline or run"
        onClick={() => setOpen(true)}
      >
        <Search size={16} aria-hidden />
        <span>Find</span>
        <kbd
          aria-hidden="true"
          data-shortcut={/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}
        />
      </button>
      {open && <Results close={() => setOpen(false)} />}
    </>
  )
}
