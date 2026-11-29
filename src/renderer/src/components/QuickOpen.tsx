import { useEffect, useMemo, useRef, useState } from 'react'
import { filterQuickOpenItems, type QuickOpenItem } from '@shared/quickOpen'
import type { ProjectOutlineItem } from '@shared/types'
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
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const items = useMemo(() => filterQuickOpenItems(files, outline, query), [files, outline, query])

  useEffect(() => {
    setSelected(0)
  }, [query])

  const pick = (item: QuickOpenItem | undefined) => {
    if (!item) return
    onClose()
    if (item.kind === 'file') onSelect(item.path)
    else onSelect(item.file, item.line)
  }

  return (
    <div className="modal-backdrop quick-open-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="quick-open" role="dialog" aria-label="Quick Open">
        <div className="quick-open-input">
          <SearchIcon size={15} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Go to file or section… (prefix @ for sections only)"
            spellCheck={false}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose()
              else if (e.key === 'ArrowDown') {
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
        <ul className="quick-open-list">
          {items.length === 0 && <li className="quick-open-empty">No matching files or sections.</li>}
          {items.map((item, i) => {
            const Icon = item.kind === 'file' ? fileIconFor(item.path) : OutlineIcon
            return (
              <li key={item.kind === 'file' ? `f:${item.path}` : `s:${item.file}:${item.line}:${i}`}>
                <button
                  className={`quick-open-item${i === selected ? ' selected' : ''}`}
                  onMouseEnter={() => setSelected(i)}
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
