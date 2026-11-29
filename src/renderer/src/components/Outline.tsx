import { memo, useState, useSyncExternalStore } from 'react'
import type { OutlineItem } from '@shared/texScan'
import type { ProjectOutlineItem } from '@shared/types'
import type { EditorManager } from '../editor/manager'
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

/** Section headings of the full thesis (following \input/\include/\subfile) or the active file. */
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
        <button className="outline-header" onClick={onToggle}>
          <span className={`tree-chevron${open ? ' open' : ''}`}>
            <ChevronIcon size={12} />
          </span>
          <span className="pane-title">{useDocument && hasMultiFile ? 'Thesis outline' : 'Outline'}</span>
        </button>
        {open && hasMultiFile && (
          <div className="outline-scope" role="tablist" aria-label="Outline scope">
            <button className={scope === 'document' ? 'active' : ''} onClick={() => setScope('document')} title="Full document (all chapters)">
              All
            </button>
            <button className={scope === 'file' ? 'active' : ''} onClick={() => setScope('file')} title="Current file only">
              File
            </button>
          </div>
        )}
      </div>
      {open && (
        <ul className="outline-list">
          {items.length === 0 && <li className="outline-empty">No sections found.</li>}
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
                  title={`${item.file}:${item.line}`}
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
