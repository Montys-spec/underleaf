import { useEffect, useMemo, useRef, useState } from 'react'
import { filterQuickOpenItems, type QuickOpenItem } from '@shared/quickOpen'
import type { ProjectOutlineItem } from '@shared/types'
import { useDialog } from './focus'
import { fileIconFor, OutlineIcon, SearchIcon } from './icons'

export type { QuickOpenItem }

interface Props {
  files: string[]
  outline: ProjectOutlineItem[]
  onSelect: (file: string, line?: number) => void
  onClose: () => void
}

/** Quick Open (`⌘P`): jump to any file in the project or any thesis section (`@` filters to sections). */
export function QuickOpen({ files, outline, onSelect, onClose }: Props) {
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const dialog = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLUListElement>(null)
  useDialog(dialog, onClose)

  const items = useMemo(() => filterQuickOpenItems(files, outline, query), [files, outline, query])

  useEffect(() => {
    setSelected(0)
  }, [query])

  useEffect(() => {
    list.current?.children[selected]?.scrollIntoView({ block: 'nearest' })
  }, [selected, items])

  const pick = (item: QuickOpenItem | undefined) => {
    if (!item) return
    onClose()
    if (item.kind === 'file') onSelect(item.path)
    else onSelect(item.file, item.line)
  }

  return (
    <div className="modal-backdrop quick-open-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={dialog} className="quick-open" role="dialog" aria-modal="true" aria-label="Go to file or section">
        <div className="quick-open-input">
          <SearchIcon size={15} />
          <input
            value={query}
            role="combobox"
            aria-expanded
            aria-controls="quick-open-list"
            aria-activedescendant={items.length ? `quick-open-${selected}` : undefined}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Go to a file or section (type @ for sections only)"
            spellCheck={false}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setSelected((i) => (items.length ? (i + 1) % items.length : 0))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setSelected((i) => (items.length ? (i - 1 + items.length) % items.length : 0))
              } else if (e.key === 'Enter') {
                e.preventDefault()
                pick(items[selected])
              }
            }}
          />
        </div>
        <ul ref={list} id="quick-open-list" className="quick-open-list" role="listbox" aria-label="Results">
          {items.length === 0 && <li className="quick-open-empty">Nothing with that name.</li>}
          {items.map((item, i) => {
            const Icon = item.kind === 'file' ? fileIconFor(item.path) : OutlineIcon
            return (
              <li key={item.kind === 'file' ? `f:${item.path}` : `s:${item.file}:${item.line}:${i}`}>
                <button
                  id={`quick-open-${i}`}
                  role="option"
                  aria-selected={i === selected}
                  tabIndex={-1}
                  className={`quick-open-item${i === selected ? ' selected' : ''}`}
                  onMouseMove={() => setSelected(i)}
                  onClick={() => pick(item)}
                >
                  <Icon size={14} />
                  <span className="quick-open-label">{item.label}</span>
                  <span className="quick-open-detail">{item.detail}</span>
                </button>
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}
