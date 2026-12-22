import { memo, useState, useSyncExternalStore } from 'react'
import type { OutlineItem } from '@shared/texScan'
import type { ProjectOutlineItem } from '@shared/types'
import type { EditorManager } from '../editor/manager'
import { moveFocus } from './focus'
import { ChevronIcon } from './icons'

interface Props {
  manager: EditorManager
  activeFile: string | null
  fileItems: OutlineItem[]
  projectItems: ProjectOutlineItem[]
  open: boolean
  onToggle: () => void
  onJump: (file: string, line: number) => void
}

/** Section headings of the full document (following \input/\include/\subfile) or the active file. */
export const Outline = memo(function Outline({ manager, activeFile, fileItems, projectItems, open, onToggle, onJump }: Props) {
  const cursor = useSyncExternalStore(manager.subscribeCursor, manager.getCursorSnapshot)
  const [scope, setScope] = useState<'document' | 'file'>('document')

  const hasMultiFile = new Set(projectItems.map((i) => i.file)).size > 1
  // Single-file projects always use live in-memory fileItems so typing updates the outline immediately.
  const useDocument = hasMultiFile && scope === 'document'
  const items: ProjectOutlineItem[] = useDocument
    ? projectItems
    : activeFile
      ? fileItems.map((it) => ({ ...it, file: activeFile }))
      : []

  const minLevel = items.length ? Math.min(...items.map((i) => i.level)) : 0
  let current = -1
  items.forEach((item, i) => {
    if (item.file === cursor.path && item.line <= cursor.line) current = i
  })

  return (
    <div className={`outline${open ? ' open' : ''}`}>
      <div className="outline-header-row">
        <button className="outline-header" onClick={onToggle} aria-expanded={open} title={`${open ? 'Hide' : 'Show'} the outline (⇧⌘O)`}>
          <span className={`tree-chevron${open ? ' open' : ''}`}>
            <ChevronIcon size={12} />
          </span>
          <span className="pane-title">{useDocument && hasMultiFile ? 'Document outline' : 'Outline'}</span>
        </button>
        {open && hasMultiFile && (
          <div className="outline-scope" role="group" aria-label="Outline scope">
            <button aria-pressed={scope === 'document'} className={scope === 'document' ? 'active' : ''} onClick={() => setScope('document')} title="The whole document, with all chapters">
              All
            </button>
            <button aria-pressed={scope === 'file'} className={scope === 'file' ? 'active' : ''} onClick={() => setScope('file')} title="Only the open file">
              File
            </button>
          </div>
        )}
      </div>
      {open && (
        <ul className="outline-list" onKeyDown={(e) => moveFocus(e, [...e.currentTarget.querySelectorAll<HTMLElement>('.outline-item')])}>
          {items.length === 0 && <li className="outline-empty">Sections and chapters appear here.</li>}
          {items.map((item, i) => {
            const showFileBadge = useDocument && hasMultiFile && (i === 0 || items[i - 1].file !== item.file)
            const shortFile = item.file.split('/').pop()
            return (
              <li key={`${item.file}:${item.line}-${i}`}>
                {showFileBadge && (
                  <div className="outline-file-sep" title={item.file}>
                    {shortFile}
                  </div>
                )}
                <button
                  className={`outline-item${i === current ? ' current' : ''}`}
                  style={{ paddingLeft: 14 + (item.level - minLevel) * 14 }}
                  onClick={() => onJump(item.file, item.line)}
                  title={`${item.title}\n${item.file}, line ${item.line}`}
                >
                  {item.title}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
})
