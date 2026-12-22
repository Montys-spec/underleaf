import { memo, useEffect, useRef, useState } from 'react'
import type { CompileResult, LogEntry, SyncTexBox } from '@shared/types'
import { pdfToolbarLayout } from '@shared/paneLayout'
import { PdfRenderer } from '../pdf/PdfRenderer'
import { setPrefs, usePrefs } from '../prefs'
import { usePopover, useWidth } from './focus'
import { LogPanel } from './LogPanel'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  DownIcon,
  DownloadIcon,
  ExternalIcon,
  FitIcon,
  FitPageIcon,
  LogIcon,
  MoonIcon,
  MoreIcon,
  RecompileIcon,
  SearchIcon,
  StopIcon,
  UndoIcon,
  UpIcon,
  ZoomInIcon,
  ZoomOutIcon
} from './icons'

export type ZoomRequest = { kind: 'in' | 'out' | 'fit' | 'fit-page'; seq: number }
export type SyncRequest = { boxes: SyncTexBox[]; seq: number }

interface Props {
  pdfUrl: string | null
  compiling: boolean
  compileStage: string | null
  result: CompileResult | null
  showLogs: boolean
  zoomRequest: ZoomRequest | null
  syncRequest: SyncRequest | null
  pdfSearchSeq: number
  draftMode: boolean
  onCompile: () => void
  onStop: () => void
  onClearCache: () => void
  onOpenSettings: () => void
  onSavePdfNow: () => void
  onToggleLogs: () => void
  onJump: (entry: LogEntry) => void
  onOpenExternal: () => void
  onSyncToPdf: () => void
  onSyncToCode: (page: number, x: number, y: number) => void
}

/** Room the Back button takes in the toolbar. */
const BACK_BUTTON = 34

export const PdfPane = memo(function PdfPane(props: Props) {
  const { pdfUrl, compiling, compileStage, result, showLogs } = props
  const prefs = usePrefs()
  const paneRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const rendererRef = useRef<PdfRenderer | null>(null)
  const [scale, setScale] = useState<number | null>(null)
  const [pageInfo, setPageInfo] = useState({ page: 0, total: 0 })
  const [pageInput, setPageInput] = useState('')
  const [editingPage, setEditingPage] = useState(false)
  const [renderError, setRenderError] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchState, setSearchState] = useState({ total: 0, current: 0 })
  const searchInputRef = useRef<HTMLInputElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLDivElement>(null)
  const [moreOpen, setMoreOpen] = useState(false)
  const [canGoBack, setCanGoBack] = useState(false)
  const layout = pdfToolbarLayout(useWidth(paneRef) - (canGoBack ? BACK_BUTTON : 0))
  const syncToCode = useRef(props.onSyncToCode)
  syncToCode.current = props.onSyncToCode

  useEffect(() => {
    const r = new PdfRenderer(containerRef.current!)
    r.onScaleChange = setScale
    r.onPageChange = (page, total) => setPageInfo((prev) => (prev.page === page && prev.total === total ? prev : { page, total }))
    r.onSearchChange = (state) => setSearchState((prev) => (prev.total === state.total && prev.current === state.current ? prev : state))
    r.onDoubleClick = (page, x, y) => syncToCode.current(page, x, y)
    r.onHistoryChange = setCanGoBack
    rendererRef.current = r
    return () => r.destroy()
  }, [])

  // Names the document in the PDF, so that each one keeps its own page and zoom.
  const documentKey = useRef('')
  documentKey.current = result?.mainFile ?? ''
  useEffect(() => {
    const r = rendererRef.current
    if (!r) return
    if (!pdfUrl) {
      r.clear()
      setScale(null)
      setPageInfo({ page: 0, total: 0 })
      return
    }
    setRenderError(null)
    const key = documentKey.current
    r.loadUrl(pdfUrl, key).catch(async () => {
      // Fallback to IPC bytes if the custom protocol stream failed.
      try {
        const bytes = await window.underleaf.readPdf()
        if (bytes) await r.load(bytes, key)
      } catch (err) {
        setRenderError(String((err as Error)?.message ?? err))
      }
    })
  }, [pdfUrl])

  useEffect(() => {
    const r = rendererRef.current
    const z = props.zoomRequest
    if (!r || !z) return
    if (z.kind === 'in') r.zoomBy(1.15)
    else if (z.kind === 'out') r.zoomBy(1 / 1.15)
    else if (z.kind === 'fit-page') r.setZoom({ mode: 'fit-page' })
    else r.setZoom({ mode: 'fit' })
  }, [props.zoomRequest])

  useEffect(() => {
    if (props.syncRequest) void rendererRef.current?.showBoxes(props.syncRequest.boxes)
  }, [props.syncRequest])

  // Each request opens the search once; later builds must not take the focus from the editor again.
  const handledSearch = useRef(0)
  useEffect(() => {
    if (props.pdfSearchSeq > handledSearch.current && pdfUrl && !showLogs) {
      handledSearch.current = props.pdfSearchSeq
      setSearchOpen(true)
      requestAnimationFrame(() => {
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      })
    }
  }, [props.pdfSearchSeq, pdfUrl, showLogs])

  useEffect(() => {
    if (!searchOpen) return
    const timer = window.setTimeout(() => {
      void rendererRef.current?.search(searchQuery).then((res) => {
        if (res) setSearchState(res)
      })
    }, 180)
    return () => window.clearTimeout(timer)
  }, [searchQuery, searchOpen])

  usePopover(menuOpen, menuRef, () => setMenuOpen(false))
  usePopover(moreOpen, moreRef, () => setMoreOpen(false))

  const closeSearch = () => {
    setSearchOpen(false)
    setSearchQuery('')
    setSearchState({ total: 0, current: 0 })
    rendererRef.current?.clearSearch()
  }

  const errors = result?.entries.filter((e) => e.level === 'error').length ?? 0
  const warnings = result?.entries.filter((e) => e.level === 'warning').length ?? 0

  const menuItem = (label: string, onClick: () => void, checked?: boolean, shortcut?: string) => (
    <button
      className="menu-item"
      role="menuitem"
      onClick={() => {
        setMenuOpen(false)
        setMoreOpen(false)
        onClick()
      }}
    >
      <span className="menu-check">{checked && <CheckIcon size={13} />}</span>
      {label}
      {shortcut && <kbd>{shortcut}</kbd>}
    </button>
  )

  const handleSyncCenter = () => {
    const r = rendererRef.current
    const container = containerRef.current
    if (!r || !container) return
    const rect = container.getBoundingClientRect()
    void r.pointAtClient(rect.left + rect.width / 2, rect.top + rect.height / 3).then((pt) => {
      if (pt) props.onSyncToCode(pt.page, pt.x, pt.y)
    })
  }

  const goBack = () => rendererRef.current?.goBack()

  const submitPage = () => {
    const n = Number(pageInput)
    setEditingPage(false)
    if (Number.isFinite(n) && n >= 1 && n <= pageInfo.total) {
      rendererRef.current?.goToPage(n)
    }
  }

  const openSearch = () => {
    setSearchOpen(true)
    requestAnimationFrame(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    })
  }

  // What does not fit beside the main buttons moves into the "…" menu.
  const canView = !!pdfUrl && !showLogs
  const zoomOut = () => rendererRef.current?.zoomBy(1 / 1.15)
  const zoomIn = () => rendererRef.current?.zoomBy(1.15)
  const fitWidth = () => rendererRef.current?.setZoom({ mode: 'fit' })
  const fitPage = () => rendererRef.current?.setZoom({ mode: 'fit-page' })
  const toggleDark = () => setPrefs({ pdfDarkMode: !prefs.pdfDarkMode })
  const allInline = layout.view && layout.zoom && layout.find && layout.sync

  return (
    <div
      ref={paneRef}
      className="pdf-pane"
      tabIndex={-1}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f' && canView) {
          e.preventDefault()
          e.stopPropagation()
          openSearch()
        }
        if (e.metaKey && e.key === '[' && canView && canGoBack) {
          e.preventDefault()
          goBack()
        }
      }}
    >
      <div className="pane-header pdf-header">
        {layout.sync && (
          <div className="sync-buttons">
            <button className="icon-btn" title="Show this page in the text (or double-click the PDF)" disabled={!canView} onClick={handleSyncCenter}>
              <ArrowLeftIcon size={15} />
            </button>
            <button className="icon-btn" title="Show the cursor position in the PDF (⌘J)" disabled={!pdfUrl} onClick={props.onSyncToPdf}>
              <ArrowRightIcon size={15} />
            </button>
          </div>
        )}
        <div className="recompile-group" ref={menuRef}>
          {compiling ? (
            <button className="btn btn-compile compiling" onClick={props.onStop} title={`${compileStage ?? 'Compiling…'} Click to stop.`} aria-label="Stop compiling">
              <span className="spinner" />
              {layout.recompileLabel && <span className="btn-text">{compileStage ?? 'Compiling…'}</span>}
              <StopIcon size={13} />
            </button>
          ) : (
            <button className="btn btn-compile" onClick={props.onCompile} title="Recompile (⌘↵ or ⌘S)" aria-label="Recompile">
              <RecompileIcon size={15} />
              {layout.recompileLabel && <span className="btn-text">{props.draftMode ? 'Draft' : 'Recompile'}</span>}
            </button>
          )}
          <button
            className="btn btn-compile btn-compile-menu"
            onClick={() => setMenuOpen((v) => !v)}
            title="Compile options"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            <ChevronDownIcon size={14} />
          </button>
          {menuOpen && (
            <div className="dropdown-menu" role="menu">
              {menuItem('Compile while I write', () => setPrefs({ autoCompile: !prefs.autoCompile }), prefs.autoCompile)}
              <div className="menu-sep" />
              {menuItem('Recompile from scratch', props.onClearCache)}
              {menuItem('Build settings…', props.onOpenSettings)}
            </div>
          )}
        </div>
        <button
          className={`btn btn-ghost logs-btn${showLogs ? ' active' : ''}`}
          onClick={props.onToggleLogs}
          title={showLogs ? 'Back to the PDF (⌘L)' : 'Messages from LaTeX (⌘L)'}
          aria-label="Build messages"
          aria-pressed={showLogs}
        >
          <LogIcon size={15} />
          {errors > 0 && <span className="badge badge-error">{errors}</span>}
          {errors === 0 && warnings > 0 && <span className="badge badge-warning">{warnings}</span>}
        </button>
        <div className="spacer" />
        {pdfUrl && (
          <>
            {result?.pdfOutdated && (
              <span className="pdf-outdated" title="The latest build failed, so this is the PDF from the last one that worked">
                {layout.recompileLabel ? 'Outdated' : 'Old'}
              </span>
            )}
            {canView && canGoBack && (
              <button className="icon-btn" title="Back to where you clicked the link (⌘[)" onClick={goBack}>
                <UndoIcon size={15} />
              </button>
            )}
            {pageInfo.total > 0 && (
              <div className="pdf-page-nav">
                {editingPage ? (
                  <input
                    className="pdf-page-input"
                    aria-label="Page number"
                    value={pageInput}
                    autoFocus
                    onChange={(e) => setPageInput(e.target.value.replace(/[^0-9]/g, ''))}
                    onBlur={submitPage}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') submitPage()
                      else if (e.key === 'Escape') setEditingPage(false)
                    }}
                  />
                ) : (
                  <button
                    className="pdf-page-btn"
                    title="Go to a page"
                    disabled={showLogs}
                    onClick={() => {
                      setPageInput(String(pageInfo.page))
                      setEditingPage(true)
                    }}
                  >
                    {pageInfo.page} / {pageInfo.total}
                  </button>
                )}
              </div>
            )}
            {canView && layout.find && (
              <button className={`icon-btn${searchOpen ? ' active' : ''}`} title="Find in PDF (⌥⌘F)" onClick={() => (searchOpen ? closeSearch() : openSearch())}>
                <SearchIcon size={15} />
              </button>
            )}
            {canView && layout.zoom && (
              <div className="zoom-controls">
                <button className="icon-btn" title="Zoom out (⌘−)" onClick={zoomOut}>
                  <ZoomOutIcon />
                </button>
                <span className="zoom-value">{scale ? `${Math.round(scale * 100)}%` : ''}</span>
                <button className="icon-btn" title="Zoom in (⌘+)" onClick={zoomIn}>
                  <ZoomInIcon />
                </button>
              </div>
            )}
            {canView && layout.view && (
              <div className="zoom-controls">
                <button className="icon-btn" title="Fit to width (⌘0)" onClick={fitWidth}>
                  <FitIcon />
                </button>
                <button className="icon-btn" title="Fit whole page" onClick={fitPage}>
                  <FitPageIcon />
                </button>
                <button className={`icon-btn${prefs.pdfDarkMode ? ' active' : ''}`} title="Dark pages" aria-pressed={prefs.pdfDarkMode} onClick={toggleDark}>
                  <MoonIcon size={15} />
                </button>
                <button className="icon-btn" title="Open in Preview" onClick={props.onOpenExternal}>
                  <ExternalIcon />
                </button>
              </div>
            )}
            <button className="btn pdf-save-btn" title="Save the PDF next to its .tex file" aria-label="Save PDF" onClick={props.onSavePdfNow}>
              <DownloadIcon size={14} />
              {layout.saveLabel && <span>Save PDF</span>}
            </button>
            {canView && !allInline && (
              <div className="menu-anchor" ref={moreRef}>
                <button className={`icon-btn${moreOpen ? ' active' : ''}`} title="More" aria-haspopup="menu" aria-expanded={moreOpen} onClick={() => setMoreOpen((v) => !v)}>
                  <MoreIcon size={16} />
                </button>
                {moreOpen && (
                  <div className="dropdown-menu align-right" role="menu">
                    {!layout.sync && (
                      <>
                        {menuItem('Show this page in the text', handleSyncCenter)}
                        {menuItem('Show the cursor in the PDF', props.onSyncToPdf, false, '⌘J')}
                        <div className="menu-sep" />
                      </>
                    )}
                    {!layout.find && menuItem('Find in PDF…', openSearch, false, '⌥⌘F')}
                    {!layout.zoom && (
                      <div className="menu-zoom">
                        <span>Zoom</span>
                        <button className="icon-btn" title="Zoom out (⌘−)" onClick={zoomOut}>
                          <ZoomOutIcon />
                        </button>
                        <span className="zoom-value">{scale ? `${Math.round(scale * 100)}%` : ''}</span>
                        <button className="icon-btn" title="Zoom in (⌘+)" onClick={zoomIn}>
                          <ZoomInIcon />
                        </button>
                      </div>
                    )}
                    {!layout.view && (
                      <>
                        {menuItem('Fit to width', fitWidth, false, '⌘0')}
                        {menuItem('Fit whole page', fitPage)}
                        <div className="menu-sep" />
                        {menuItem('Dark pages', toggleDark, prefs.pdfDarkMode)}
                        {menuItem('Open in Preview', props.onOpenExternal)}
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
      {searchOpen && !showLogs && pdfUrl && (
        <div className="pdf-search-bar">
          <input
            ref={searchInputRef}
            // Focused as soon as it exists; the frame callbacks above only cover reopening it.
            autoFocus
            aria-label="Find in PDF"
            value={searchQuery}
            placeholder="Find in PDF…"
            spellCheck={false}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void rendererRef.current?.nextSearchMatch(e.shiftKey ? -1 : 1).then((res) => res && setSearchState(res))
              } else if (e.key === 'Escape') {
                closeSearch()
              }
            }}
          />
          <span className="pdf-search-count">
            {searchQuery.trim() ? (searchState.total ? `${searchState.current} / ${searchState.total}` : '0 matches') : ''}
          </span>
          <button
            className="icon-btn"
            title="Previous match (⇧↵)"
            disabled={searchState.total === 0}
            onClick={() => void rendererRef.current?.nextSearchMatch(-1).then((res) => res && setSearchState(res))}
          >
            <UpIcon size={14} />
          </button>
          <button
            className="icon-btn"
            title="Next match (↵)"
            disabled={searchState.total === 0}
            onClick={() => void rendererRef.current?.nextSearchMatch(1).then((res) => res && setSearchState(res))}
          >
            <DownIcon size={14} />
          </button>
          <button className="icon-btn" title="Close (Esc)" onClick={closeSearch}>
            <CloseIcon size={13} />
          </button>
        </div>
      )}
      <div className="pdf-body">
        <div
          ref={containerRef}
          className={`pdf-scroll${prefs.pdfDarkMode ? ' pdf-inverted' : ''}`}
          style={{ visibility: showLogs ? 'hidden' : 'visible' }}
        />
        {!pdfUrl && !showLogs && (
          <div className="pdf-empty">
            {compiling ? (
              <p>{'Making your PDF…'}</p>
            ) : result ? (
              <>
                <p>No PDF could be made.</p>
                <button className="btn" onClick={props.onToggleLogs}>See what went wrong</button>
              </>
            ) : (
              <p>Your PDF will appear here.</p>
            )}
          </div>
        )}
        {renderError && !showLogs && <div className="pdf-error">Could not display the PDF: {renderError}</div>}
        {showLogs && (
          <div className="log-overlay">
            <LogPanel result={result} onJump={props.onJump} onCompile={props.onCompile} />
          </div>
        )}
      </div>
    </div>
  )
})
