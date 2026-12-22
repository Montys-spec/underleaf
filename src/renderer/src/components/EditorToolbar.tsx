import { redo, undo } from '@codemirror/commands'
import { memo, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { nextIndex } from '@shared/listNav'
import { editorToolbarLayout } from '@shared/paneLayout'
import { currentHeading, headingsFor, insertFigure, insertLink, insertList, insertMath, insertReference, insertTable, setHeading, toggleCommand } from '../editor/commands'
import type { EditorManager } from '../editor/manager'
import { usePopover, useWidth } from './focus'
import { BulletListIcon, ChevronDownIcon, ImageIcon, LinkIcon, NumberListIcon, PlusIcon, QuoteIcon, RedoIcon, TableIcon, TagIcon, UndoIcon, UploadIcon } from './icons'

export type EditorMode = 'code' | 'visual'

interface Props {
  manager: EditorManager
  mode: EditorMode
  /** Image files in the project, as paths to use in \includegraphics. */
  images: string[]
  onModeChange: (mode: EditorMode) => void
  onUploadImage: () => Promise<string | null>
}

type Popover = 'insert' | 'figure' | 'table' | null

interface Action {
  label: string
  shortcut?: string
  icon: ReactNode
  className?: string
  run: () => void
}

const GRID = 8

export const EditorToolbar = memo(function EditorToolbar({ manager, mode, images, onModeChange, onUploadImage }: Props) {
  const [popover, setPopover] = useState<Popover>(null)
  const [grid, setGrid] = useState({ rows: 0, cols: 0 })
  const ref = useRef<HTMLDivElement>(null)
  const anchor = useRef<HTMLDivElement>(null)
  const layout = editorToolbarLayout(useWidth(ref))
  const cursor = useSyncExternalStore(manager.subscribeCursor, manager.getCursorSnapshot)
  const view = manager.view
  const heading = currentHeading(view)
  void cursor
  usePopover(popover !== null, anchor, () => setPopover(null))
  // Opened from the Insert menu with the keyboard: carry on inside the new popover.
  useEffect(() => {
    if (popover && document.activeElement === document.body) anchor.current?.querySelector<HTMLElement>('.tb-popover button')?.focus()
  }, [popover])

  const groups: Record<'history' | 'styles' | 'lists' | 'inline' | 'blocks', Action[]> = {
    history: [
      { label: 'Undo', shortcut: '⌘Z', icon: <UndoIcon size={15} />, run: () => undo(view) },
      { label: 'Redo', shortcut: '⇧⌘Z', icon: <RedoIcon size={15} />, run: () => redo(view) }
    ],
    styles: [
      { label: 'Bold', shortcut: '⌘B', icon: <b>B</b>, className: 'tb-text', run: () => toggleCommand(view, 'textbf') },
      { label: 'Italic', shortcut: '⌘I', icon: <i>I</i>, className: 'tb-text', run: () => toggleCommand(view, 'textit') }
    ],
    lists: [
      { label: 'Bulleted list', icon: <BulletListIcon size={16} />, run: () => insertList(view, 'itemize') },
      { label: 'Numbered list', icon: <NumberListIcon size={16} />, run: () => insertList(view, 'enumerate') }
    ],
    inline: [
      { label: 'Formula in the text', icon: <span className="tb-math">π</span>, className: 'tb-text', run: () => insertMath(view, false) },
      { label: 'Formula on its own line', icon: <span className="tb-math">Σ</span>, className: 'tb-text', run: () => insertMath(view, true) },
      { label: 'Link', icon: <LinkIcon size={15} />, run: () => insertLink(view) },
      { label: 'Cross-reference', icon: <TagIcon size={15} />, run: () => insertReference(view, 'ref') },
      { label: 'Citation', icon: <QuoteIcon size={15} />, run: () => insertReference(view, 'cite') }
    ],
    blocks: [
      { label: 'Figure…', icon: <ImageIcon size={16} />, run: () => setPopover((p) => (p === 'figure' ? null : 'figure')) },
      { label: 'Table…', icon: <TableIcon size={16} />, run: () => setPopover((p) => (p === 'table' ? null : 'table')) }
    ]
  }
  // Groups that do not fit are offered by name in the Insert menu instead of being cut off.
  const overflow = (['styles', 'lists', 'inline', 'blocks'] as const).filter((g) => !layout[g])

  // Buttons act on the editor without stealing its focus or selection.
  const keepFocus = (e: React.MouseEvent) => e.preventDefault()
  const group = (name: keyof typeof groups) =>
    layout[name] && (
      <div className="tb-group">
        {groups[name].map((a) => (
          <button key={a.label} className={`tb-btn ${a.className ?? ''}`} title={a.shortcut ? `${a.label} (${a.shortcut})` : a.label} onMouseDown={keepFocus} onClick={a.run}>
            {a.icon}
          </button>
        ))}
      </div>
    )

  return (
    <div className="editor-toolbar" ref={ref} role="toolbar" aria-label="Formatting">
      <div className="mode-switch" role="group" aria-label="Editor mode">
        <button aria-pressed={mode === 'code'} aria-label="Code Editor" title="Edit the LaTeX code (⌥⌘1)" className={mode === 'code' ? 'active' : ''} onClick={() => onModeChange('code')}>
          {layout.inline ? 'Code Editor' : 'Code'}
        </button>
        <button aria-pressed={mode === 'visual'} aria-label="Visual Editor" title="Edit the text as it will look (⌥⌘2)" className={mode === 'visual' ? 'active' : ''} onClick={() => onModeChange('visual')}>
          {layout.inline ? 'Visual Editor' : 'Visual'}
        </button>
      </div>
      {group('history')}
      <div className="tb-group tb-group-select">
        <select className="tb-select" value={heading} title="Text style" aria-label="Text style" onChange={(e) => setHeading(view, e.target.value)}>
          {headingsFor(view.state).map((h) => (
            <option key={h.value} value={h.value}>
              {h.label}
            </option>
          ))}
        </select>
      </div>
      {group('styles')}
      {group('lists')}
      {group('inline')}
      <div className="tb-anchor" ref={anchor}>
        {group('blocks')}
        {overflow.length > 0 && (
          <div className="tb-group">
            <button
              className={`tb-btn tb-insert${popover === 'insert' ? ' active' : ''}`}
              title="Insert"
              aria-expanded={popover !== null}
              aria-haspopup="menu"
              onMouseDown={keepFocus}
              onClick={() => setPopover(popover ? null : 'insert')}
            >
              <PlusIcon size={15} />
              {layout.insertLabel && <span>Insert</span>}
              <ChevronDownIcon size={12} />
            </button>
          </div>
        )}
        {popover === 'insert' && (
          <div className="tb-popover" role="menu">
            {overflow.map((name, i) => (
              <div key={name} role="none">
                {i > 0 && <div className="menu-sep" />}
                {groups[name].map((a) => (
                  <button
                    key={a.label}
                    role="menuitem"
                    className="menu-item"
                    onMouseDown={keepFocus}
                    onClick={() => {
                      setPopover(null)
                      a.run()
                    }}
                  >
                    <span className="menu-icon">{a.icon}</span>
                    {a.label}
                    {a.shortcut && <kbd>{a.shortcut}</kbd>}
                  </button>
                ))}
              </div>
            ))}
          </div>
        )}
        {popover === 'figure' && (
          <div className="tb-popover figure-picker">
            <div className="menu-label">Insert figure</div>
            {images.length === 0 && <p className="hint">No images in this project yet.</p>}
            <div className="figure-list">
              {images.map((img) => (
                <button
                  key={img}
                  className="menu-item"
                  title={img}
                  onMouseDown={keepFocus}
                  onClick={() => {
                    setPopover(null)
                    insertFigure(view, img)
                  }}
                >
                  <span className="menu-text">{img}</span>
                </button>
              ))}
            </div>
            <div className="menu-sep" />
            <button
              className="menu-item"
              onClick={async () => {
                setPopover(null)
                const path = await onUploadImage()
                if (path) insertFigure(view, path)
              }}
            >
              <UploadIcon size={13} /> Add an image from your Mac…
            </button>
          </div>
        )}
        {popover === 'table' && (
          <div className="tb-popover table-picker" onMouseLeave={() => setGrid({ rows: 0, cols: 0 })}>
            <div className="menu-label">{grid.rows ? `${grid.rows} × ${grid.cols} table` : 'Choose a table size'}</div>
            <div
              className="table-grid"
              onKeyDown={(e) => {
                const cells = [...e.currentTarget.querySelectorAll('button')]
                const at = cells.indexOf(document.activeElement as HTMLButtonElement)
                const row = Math.floor(at / GRID)
                const vertical = e.key === 'ArrowUp' || e.key === 'ArrowDown'
                const next = vertical ? nextIndex(e.key, row, GRID) : nextIndex(e.key, at % GRID, GRID)
                if (at < 0 || next === null) return
                e.preventDefault()
                cells[vertical ? next * GRID + (at % GRID) : row * GRID + next].focus()
              }}
            >
              {Array.from({ length: GRID * GRID }, (_, k) => {
                const r = Math.floor(k / GRID) + 1
                const c = (k % GRID) + 1
                return (
                  <button
                    key={k}
                    className={r <= grid.rows && c <= grid.cols ? 'on' : ''}
                    tabIndex={k === 0 ? 0 : -1}
                    onMouseEnter={() => setGrid({ rows: r, cols: c })}
                    onFocus={() => setGrid({ rows: r, cols: c })}
                    onMouseDown={keepFocus}
                    onClick={() => {
                      setPopover(null)
                      insertTable(view, r, c)
                    }}
                    aria-label={`${r} rows, ${c} columns`}
                  />
                )
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  )
})
