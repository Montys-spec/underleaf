import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import type { EditorManager } from '../editor/manager'
import { moveFocus } from './focus'
import { CloseIcon, LeafIcon, NewFileIcon, WarningIcon, fileIconFor } from './icons'

export const IMAGE_EXT = /\.(png|jpe?g|gif|svg|webp|bmp)$/i
/** Files that are not text and not previewable as images. */
export const BINARY_EXT = /\.(pdf|eps|ps|zip|gz|tar|ttf|otf|woff2?|tiff?|docx?|xlsx?|pptx?|mp4|mov)$/i

interface Props {
  manager: EditorManager
  tabs: string[]
  active: string | null
  dirty: Set<string>
  conflicted: Set<string>
  onSelect: (path: string) => void
  onClose: (path: string) => void
  onTabContextMenu: (path: string, x: number, y: number) => void
  onResolveConflict: (path: string, action: 'keep' | 'reload') => void
  onReveal: (path: string) => void
  /** Formatting toolbar, shown above LaTeX files. */
  toolbar?: ReactNode
  /** The project has no LaTeX file yet, so offer to create one. */
  empty: boolean
  onCreateMain: () => void
  onUseTemplate: () => void
}

export const EditorPane = memo(function EditorPane({
  manager,
  tabs,
  active,
  dirty,
  conflicted,
  onSelect,
  onClose,
  onTabContextMenu,
  onResolveConflict,
  onReveal,
  toolbar,
  empty,
  onCreateMain,
  onUseTemplate
}: Props) {
  const host = useRef<HTMLDivElement>(null)
  const tabBar = useRef<HTMLDivElement>(null)
  const isImage = !!active && IMAGE_EXT.test(active)
  const isBinary = !!active && BINARY_EXT.test(active)
  const hasConflict = !!active && conflicted.has(active)

  useEffect(() => {
    host.current?.appendChild(manager.view.dom)
    return () => manager.view.dom.remove()
  }, [manager])

  // Opening a file from the tree or Quick Open must not leave its tab scrolled out of sight.
  useEffect(() => {
    tabBar.current?.querySelector('.tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active, tabs])

  return (
    <div className="editor-pane">
      <div
        ref={tabBar}
        className="tab-bar"
        role="tablist"
        aria-label="Open files"
        onKeyDown={(e) => {
          const tab = document.activeElement?.closest<HTMLElement>('.tab')
          const path = tab?.dataset.path
          if (!tab || !path || e.metaKey || e.ctrlKey || e.altKey) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onSelect(path)
          } else if (e.key === 'Delete' || e.key === 'Backspace') {
            e.preventDefault()
            onClose(path)
          } else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
            e.preventDefault()
            const r = tab.getBoundingClientRect()
            onTabContextMenu(path, r.left + 12, r.bottom)
          } else if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') moveFocus(e, [...e.currentTarget.querySelectorAll<HTMLElement>('.tab')])
        }}
      >
        {tabs.map((t) => {
          const Icon = fileIconFor(t)
          return (
            <div
              key={t}
              role="tab"
              aria-selected={t === active}
              tabIndex={t === active ? 0 : -1}
              data-path={t}
              className={`tab${t === active ? ' active' : ''}${conflicted.has(t) ? ' conflicted' : ''}`}
              onClick={() => onSelect(t)}
              onAuxClick={(e) => e.button === 1 && onClose(t)}
              onContextMenu={(e) => {
                e.preventDefault()
                onTabContextMenu(t, e.clientX, e.clientY)
              }}
              title={t}
            >
              <Icon size={13} />
              <span className="tab-name">{t.split('/').pop()}</span>
              <button
                tabIndex={-1}
                className={`tab-close${dirty.has(t) ? ' dirty' : ''}`}
                onClick={(e) => {
                  e.stopPropagation()
                  onClose(t)
                }}
                title={dirty.has(t) ? 'Not saved yet. Close tab (⌘W)' : 'Close tab (⌘W)'}
              >
                <CloseIcon size={11} />
              </button>
            </div>
          )
        })}
      </div>
      {toolbar && active?.endsWith('.tex') && toolbar}
      {hasConflict && active && (
        <div className="conflict-banner" role="alert">
          <WarningIcon size={15} />
          <span className="conflict-text">
            <b>{active.split('/').pop()}</b> changed on disk while you have unsaved edits. Autosave is paused for this file.
          </span>
          <div className="conflict-actions">
            <button className="btn btn-small btn-primary" onClick={() => onResolveConflict(active, 'keep')}>
              Keep Mine
            </button>
            <button className="btn btn-small" onClick={() => onResolveConflict(active, 'reload')}>
              Reload from Disk
            </button>
          </div>
        </div>
      )}
      <div className="editor-body">
        <div ref={host} className="editor-host" style={{ display: active && !isImage && !isBinary ? 'block' : 'none' }} />
        {isImage && <ImagePreview path={active!} />}
        {isBinary && (
          <div className="editor-placeholder">
            <p>{active!.split('/').pop()} can't be edited here.</p>
            <button className="btn" onClick={() => onReveal(active!)}>Show in Finder</button>
          </div>
        )}
        {!active && (
          <div className="editor-placeholder">
            {empty ? (
              <>
                <LeafIcon size={30} className="placeholder-leaf" />
                <h2>Start your document</h2>
                <p>This project has no LaTeX file yet.</p>
                <div className="placeholder-actions">
                  <button className="btn btn-primary" onClick={onUseTemplate}>
                    Start from a template…
                  </button>
                  <button className="btn" onClick={onCreateMain}>
                    <NewFileIcon size={15} /> Create main.tex
                  </button>
                </div>
              </>
            ) : (
              <p>Choose a file on the left, or press ⌘P to find one.</p>
            )}
          </div>
        )}
      </div>
    </div>
  )
})

function ImagePreview({ path }: { path: string }) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let revoked = false
    let objectUrl: string | null = null
    window.underleaf.readBinary(path).then((bytes) => {
      if (revoked) return
      const type = path.endsWith('.svg') ? 'image/svg+xml' : ''
      objectUrl = URL.createObjectURL(new Blob([bytes as BlobPart], { type }))
      setUrl(objectUrl)
    })
    return () => {
      revoked = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [path])
  return <div className="image-preview">{url && <img src={url} alt={path} />}</div>
}
