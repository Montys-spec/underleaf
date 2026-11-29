import { memo, useEffect, useRef, useState } from 'react'
import type { CompileResult, CompileTargetMode, Compiler, LogEntry, SyncTexBox } from '@shared/types'
import { PdfRenderer } from '../pdf/PdfRenderer'
import { setPrefs, usePrefs } from '../prefs'
import { LogPanel } from './LogPanel'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  DownIcon,
  ExternalIcon,
  FitIcon,
  FitPageIcon,
  LogIcon,
  MoonIcon,
  RecompileIcon,
  SearchIcon,
  StopIcon,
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
  compiler: Compiler
  draftMode: boolean
  compileTargetMode: CompileTargetMode
  onCompile: () => void
  onStop: () => void
  onClearCache: () => void
  onSetCompiler: (c: Compiler) => void
  onToggleDraft: (draft: boolean) => void
  onSetTargetMode: (mode: CompileTargetMode) => void
  onToggleLogs: () => void
  onJump: (entry: LogEntry) => void
  onOpenExternal: () => void
  onSyncToPdf: () => void
  onSyncToCode: (page: number, x: number, y: number) => void
}

const COMPILER_LABEL: Record<Compiler, string> = { pdflatex: 'pdfLaTeX', xelatex: 'XeLaTeX', lualatex: 'LuaLaTeX' }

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
  const syncToCode = useRef(props.onSyncToCode)
  syncToCode.current = props.onSyncToCode

  useEffect(() => {
    const r = new PdfRenderer(containerRef.current!)
    r.onScaleChange = setScale
    r.onPageChange = (page, total) => setPageInfo((prev) => (prev.page === page && prev.total === total ? prev : { page, total }))
    r.onSearchChange = (state) => setSearchState((prev) => (prev.total === state.total && prev.current === state.current ? prev : state))
    r.onDoubleClick = (page, x, y) => syncToCode.current(page, x, y)
    rendererRef.current = r
    return () => r.destroy()
  }, [])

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
    r.loadUrl(pdfUrl).catch(async () => {
      // Fallback to IPC bytes if the custom protocol stream failed.
      try {
        const bytes = await window.underleaf.readPdf()
        if (bytes) await r.load(bytes)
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

  useEffect(() => {
    if (props.pdfSearchSeq > 0 && pdfUrl && !showLogs) {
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

  useEffect(() => {
    if (!menuOpen) return
    const close = (e: MouseEvent) => !menuRef.current?.contains(e.target as Node) && setMenuOpen(false)
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [menuOpen])

  const closeSearch = () => {
    setSearchOpen(false)
    setSearchQuery('')
    setSearchState({ total: 0, current: 0 })
    rendererRef.current?.clearSearch()
  }

  const errors = result?.entries.filter((e) => e.level === 'error').length ?? 0
  const warnings = result?.entries.filter((e) => e.level === 'warning').length ?? 0

  const menuItem = (label: string, onClick: () => void, checked?: boolean) => (
    <button
      className="menu-item"
      onClick={() => {
        setMenuOpen(false)
        onClick()
      }}
    >
      <span className="menu-check">{checked && <CheckIcon size={13} />}</span>
      {label}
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

  const submitPage = () => {
    const n = Number(pageInput)
    setEditingPage(false)
    if (Number.isFinite(n) && n >= 1 && n <= pageInfo.total) {
      rendererRef.current?.goToPage(n)
    }
  }

  return (
    <div
      ref={paneRef}
      className="pdf-pane"
      tabIndex={-1}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f' && pdfUrl && !showLogs) {
          e.preventDefault()
          e.stopPropagation()
          setSearchOpen(true)
          requestAnimationFrame(() => {
            searchInputRef.current?.focus()
            searchInputRef.current?.select()
          })
        }
      }}
    >
      <div className="pane-header pdf-header">
        <div className="sync-buttons">
          <button className="icon-btn" title="Go to code location of the PDF (or double-click the PDF)" disabled={!pdfUrl} onClick={handleSyncCenter}>
            <ArrowLeftIcon size={15} />
          </button>
          <button className="icon-btn" title="Show cursor position in the PDF (⌘J)" disabled={!pdfUrl} onClick={props.onSyncToPdf}>
            <ArrowRightIcon size={15} />
          </button>
        </div>
        <div className="recompile-group" ref={menuRef}>
          {compiling ? (
            <button className="btn btn-compile compiling" onClick={props.onStop} title="Stop compiling">
              <span className="spinner" /> {compileStage ?? 'Compiling…'} <StopIcon size={13} />
            </button>
          ) : (
            <button className="btn btn-compile" onClick={props.onCompile} title="Recompile (⌘↵ or ⌘S)">
              <RecompileIcon size={15} /> {props.draftMode ? 'Draft compile' : 'Recompile'}
            </button>
          )}
          <button className="btn btn-compile btn-compile-menu" onClick={() => setMenuOpen((v) => !v)} title="Compile options" aria-expanded={menuOpen}>
            <ChevronDownIcon size={14} />
          </button>
          {menuOpen && (
            <div className="dropdown-menu">
              <div className="menu-label">Auto compile</div>
              {menuItem('On', () => setPrefs({ autoCompile: true }), prefs.autoCompile)}
              {menuItem('Off', () => setPrefs({ autoCompile: false }), !prefs.autoCompile)}
              <div className="menu-sep" />
              <div className="menu-label">Draft mode (fast single pass)</div>
              {menuItem('On', () => props.onToggleDraft(true), props.draftMode)}
              {menuItem('Off', () => props.onToggleDraft(false), !props.draftMode)}
              <div className="menu-sep" />
              <div className="menu-label">Compile target</div>
              {menuItem('Auto (active standalone or main)', () => props.onSetTargetMode('auto'), props.compileTargetMode === 'auto')}
              {menuItem('Always main document', () => props.onSetTargetMode('main'), props.compileTargetMode === 'main')}
              <div className="menu-sep" />
              <div className="menu-label">Save PDF next to the .tex file</div>
              {menuItem('On', () => setPrefs({ savePdf: true }), prefs.savePdf)}
              {menuItem('Off', () => setPrefs({ savePdf: false }), !prefs.savePdf)}
              <div className="menu-sep" />
              <div className="menu-label">Compiler</div>
              {(Object.keys(COMPILER_LABEL) as Compiler[]).map((c) => (
                <div key={c}>{menuItem(COMPILER_LABEL[c], () => props.onSetCompiler(c), props.compiler === c)}</div>
              ))}
              <div className="menu-sep" />
              {menuItem('Recompile from scratch', props.onClearCache)}
            </div>
          )}
        </div>
        <button className={`btn btn-ghost logs-btn${showLogs ? ' active' : ''}`} onClick={props.onToggleLogs} title="Logs and output (⌘L)">
          <LogIcon size={15} />
          {errors > 0 && <span className="badge badge-error">{errors}</span>}
          {errors === 0 && warnings > 0 && <span className="badge badge-warning">{warnings}</span>}
        </button>
        <div className="spacer" />
        {!showLogs && pdfUrl && (
          <div className="zoom-controls">
            {pageInfo.total > 0 && (
              <div className="pdf-page-nav" title="Click to jump to a page">
                {editingPage ? (
                  <input
                    className="pdf-page-input"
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
            <button
              className={`icon-btn${searchOpen ? ' active' : ''}`}
              title="Find in PDF (⌘F in PDF)"
              onClick={() => {
                if (searchOpen) closeSearch()
                else {
                  setSearchOpen(true)
                  requestAnimationFrame(() => searchInputRef.current?.focus())
                }
              }}
            >
              <SearchIcon size={15} />
            </button>
            <button className="icon-btn" title="Zoom out (⌘−)" onClick={() => rendererRef.current?.zoomBy(1 / 1.15)}>
              <ZoomOutIcon />
            </button>
            <span className="zoom-value">{scale ? `${Math.round(scale * 100)}%` : ''}</span>
            <button className="icon-btn" title="Zoom in (⌘=)" onClick={() => rendererRef.current?.zoomBy(1.15)}>
              <ZoomInIcon />
            </button>
            <button className="icon-btn" title="Fit to width (⌘0)" onClick={() => rendererRef.current?.setZoom({ mode: 'fit' })}>
              <FitIcon />
            </button>
            <button className="icon-btn" title="Fit whole page" onClick={() => rendererRef.current?.setZoom({ mode: 'fit-page' })}>
              <FitPageIcon />
            </button>
            <button
              className={`icon-btn${prefs.pdfDarkMode ? ' active' : ''}`}
              title="Toggle dark / inverted PDF reading mode"
              onClick={() => setPrefs({ pdfDarkMode: !prefs.pdfDarkMode })}
            >
              <MoonIcon size={15} />
            </button>
            <button className="icon-btn" title="Open in Preview" onClick={props.onOpenExternal}>
              <ExternalIcon />
            </button>
          </div>
        )}
      </div>
      {searchOpen && !showLogs && pdfUrl && (
        <div className="pdf-search-bar">
          <input
            ref={searchInputRef}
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
              <p>{compileStage ? `Compiling (${compileStage})…` : 'Compiling your document…'}</p>
            ) : result ? (
              <>
                <p>No PDF was produced.</p>
                <button className="btn" onClick={props.onToggleLogs}>View logs</button>
              </>
            ) : (
              <p>Press Recompile to build the PDF.</p>
            )}
          </div>
        )}
        {renderError && !showLogs && <div className="pdf-error">Could not display the PDF: {renderError}</div>}
        {showLogs && (
          <div className="log-overlay">
            <LogPanel result={result} onJump={props.onJump} />
          </div>
        )}
      </div>
    </div>
  )
})
