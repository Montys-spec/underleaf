import { openSearchPanel } from '@codemirror/search'
import { findReferences, jumpToDefinition, renameSymbol, serverCompletionSource } from '@codemirror/lsp-client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { documentLanguage, findOutline, findStructureEvents, type OutlineItem } from '@shared/texScan'
import type {
  CompileResult,
  FileNode,
  LogEntry,
  LspStatus,
  MenuCommand,
  ProjectInfo,
  ProjectOutlineItem,
  ProjectPreambleContext,
  ProjectSettings,
  ProjectSymbols
} from '@shared/types'
import { fallbackSource, snippetSource } from '../editor/completions'
import { BIB_EXT, EditorManager, LATEX_EXT } from '../editor/manager'
import { forgetWord, ignoreWord, misspelledWordAt, proseSample } from '../editor/spell'
import { clampEditorShare, MAX_SIDEBAR, MIN_PANE, MIN_SIDEBAR } from '@shared/paneLayout'
import type { ImageSource } from '../editor/visual/widgets'
import { TexlabClient } from '../lsp/texlab'
import { pdfToImageUrl } from '../pdf/thumbnail'
import { getPrefs, setPrefs, usePrefs, type Prefs } from '../prefs'
import { load, save } from '../storage'
import { ContextMenu, type MenuItem, type MenuRequest } from './ContextMenu'
import { ConfirmDialog, DiffDialog, errorMessage, PromptDialog, SettingsDialog, TemplateDialog, WordCountDialog, type ConfirmRequest, type PromptRequest } from './Dialogs'
import { BINARY_EXT, EditorPane, IMAGE_EXT } from './EditorPane'
import { EditorToolbar, type EditorMode } from './EditorToolbar'
import { FileTree, parentDir } from './FileTree'
import { dialogOpen } from './focus'
import { GitPanel } from './GitPanel'
import { FilesIcon, GitIcon, HomeIcon, LeafIcon, SearchIcon, SettingsIcon, SidebarIcon, TextIcon, WarningIcon } from './icons'
import { Outline } from './Outline'
import { PdfPane, type SyncRequest, type ZoomRequest } from './PdfPane'
import { QuickOpen } from './QuickOpen'
import { SearchPanel } from './SearchPanel'
import { Splitter } from './Splitter'
import { StatusBar } from './StatusBar'

const api = window.underleaf
const AUTOSAVE_MS = 800
const AUTOCOMPILE_MS = 2500
const SPLITTER_W = 5

/** What replaces the workspace: the start page, a picked or new project, or one opened from Finder. */
export type LeaveTarget = 'home' | 'open' | 'new' | 'pending'

type SidebarTab = 'files' | 'search' | 'git'

interface Props {
  initial: ProjectInfo
  /** Called after unsaved work is flushed; the parent decides what replaces the workspace. */
  onLeave: (next: LeaveTarget) => void
}

interface Toast {
  message: string
  action?: { label: string; run: () => void }
}

function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name
}

const FIGURE_EXT = /\.(png|jpe?g|gif|svg|pdf|eps|webp)$/i
// Folders LaTeX projects commonly keep figures in, tried when \graphicspath is not set.
const FIGURE_DIRS = ['', 'figures/', 'figs/', 'images/', 'img/', 'graphics/', 'pictures/', 'plots/']

function flatten(nodes: FileNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.type === 'dir') flatten(n.children ?? [], out)
    else out.push(n.path)
  }
  return out
}

function hasDir(nodes: FileNode[], dirPath: string): boolean {
  for (const n of nodes) {
    if (n.type === 'dir') {
      if (n.path === dirPath) return true
      if (dirPath.startsWith(n.path + '/') && n.children && hasDir(n.children, dirPath)) return true
    }
  }
  return false
}

/** `target` written relative to directory `from` (both project-relative). */
function relativeTo(from: string, target: string): string {
  if (!from) return target
  const a = from.split('/')
  const b = target.split('/')
  while (a.length && b.length > 1 && a[0] === b[0]) {
    a.shift()
    b.shift()
  }
  return [...a.map(() => '..'), ...b].join('/')
}

function joinNormal(dir: string, rel: string): string {
  const out: string[] = []
  for (const seg of [...dir.split('/'), ...rel.split('/')]) {
    if (!seg || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return out.join('/')
}

function treeHas(nodes: FileNode[], path: string): boolean {
  for (const n of nodes) {
    if (n.path === path) return true
    if (n.children && path.startsWith(n.path + '/') && treeHas(n.children, path)) return true
  }
  return false
}

/** Whether editing this file can change the PDF; notes and other loose files should not start a build. */
function affectsBuild(path: string, last: CompileResult | null): boolean {
  return LATEX_EXT.test(path) || BIB_EXT.test(path) || !last?.inputs || last.inputs.includes(path)
}

export function Workspace({ initial, onLeave }: Props) {
  const [info, setInfo] = useState(initial)
  const [tabs, setTabs] = useState<string[]>([])
  const [active, setActive] = useState<string | null>(null)
  const [dirty, setDirty] = useState<Set<string>>(new Set())
  const [conflicted, setConflicted] = useState<Set<string>>(new Set())
  const [compiling, setCompiling] = useState(false)
  const [compileStage, setCompileStage] = useState<string | null>(null)
  const [result, setResult] = useState<CompileResult | null>(null)
  const [pdfUrl, setPdfUrl] = useState<string | null>(null)
  const [showLogs, setShowLogs] = useState(false)
  const [zoomRequest, setZoomRequest] = useState<ZoomRequest | null>(null)
  const [syncRequest, setSyncRequest] = useState<SyncRequest | null>(null)
  const [pdfSearchSeq, setPdfSearchSeq] = useState(0)
  const [prompt, setPrompt] = useState<PromptRequest | null>(null)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const [menu, setMenu] = useState<MenuRequest | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [wordCountOpen, setWordCountOpen] = useState(false)
  const [quickOpen, setQuickOpen] = useState(false)
  const [diffPath, setDiffPath] = useState<string | null>(null)
  const [toast, setToast] = useState<Toast | null>(null)
  const [pickTemplate, setPickTemplate] = useState(false)
  /** A build script whose banner the user closed; it stays skipped. */
  const [hiddenScript, setHiddenScript] = useState<string | null>(null)
  const [sidebarVisible, setSidebarVisible] = useState(() => load('sidebarVisible', true))
  const [sidebarW, setSidebarW] = useState(() => load('sidebarWidth', 240))
  const [editorFrac, setEditorFrac] = useState(() => load('editorFraction', 0.5))
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>(() => load('sidebarTab', 'files'))
  const [outlineOpen, setOutlineOpen] = useState(() => load('outlineOpen', true))
  const [fileOutline, setFileOutline] = useState<OutlineItem[]>([])
  const [projectOutlineItems, setProjectOutlineItems] = useState<ProjectOutlineItem[]>([])
  const [searchFocus, setSearchFocus] = useState(0)
  const [gitRefresh, setGitRefresh] = useState(0)
  const [lspStatus, setLspStatus] = useState<LspStatus>({ available: false, error: 'Starting texlab…' })
  const [activeSpellLang, setActiveSpellLang] = useState<string | null | undefined>(null)
  const prefs = usePrefs()

  const bodyRef = useRef<HTMLDivElement>(null)
  const compilingRef = useRef(false)
  /** A build asked for while another one was running. */
  const pendingCompile = useRef<{ auto: boolean } | null>(null)
  const compileEnded = useRef(0)
  /** The logs were opened by a failed build, so the next PDF closes them again. */
  const autoLogs = useRef(false)
  const autosaveTimer = useRef<number | undefined>(undefined)
  const autocompileTimer = useRef<number | undefined>(undefined)
  const outlineTimer = useRef<number | undefined>(undefined)
  const toastTimer = useRef<number | undefined>(undefined)
  const saveChainRef = useRef<Promise<void> | null>(null)
  const saveAgainRef = useRef(false)
  const errorCursorRef = useRef(-1)
  const resultRef = useRef<CompileResult | null>(null)
  const symbolsRef = useRef<ProjectSymbols | null>(null)
  const conflictedRef = useRef<Set<string>>(new Set())
  conflictedRef.current = conflicted
  // Detected spelling language per open file (when the preference is "auto").
  const spellLangs = useRef(new Map<string, string | null>())
  const allFiles = useMemo(() => flatten(info.tree), [info.tree])
  const filesRef = useRef<string[]>(allFiles)
  filesRef.current = allFiles
  const treeRef = useRef<FileNode[]>(info.tree)
  treeRef.current = info.tree
  const mainDir = useMemo(() => parentDir(info.settings.mainFile), [info.settings.mainFile])
  const mainDirRef = useRef(mainDir)
  mainDirRef.current = mainDir
  const preambleCtxRef = useRef<ProjectPreambleContext>({
    macros: {},
    graphicsPaths: [],
    language: null,
    needsUnicodeEngine: false,
    files: [initial.settings.mainFile]
  })
  const imageCache = useRef(new Map<string, Promise<string | null>>())

  const clearImageCache = useCallback(() => {
    const entries = [...imageCache.current.values()]
    imageCache.current.clear()
    for (const p of entries) {
      void p.then((url) => {
        if (url && url.startsWith('blob:')) URL.revokeObjectURL(url)
      })
    }
  }, [])

  // Loads figures for the visual editor the way LaTeX finds them: relative to the main
  // document, through \graphicspath, with or without a file extension.
  const images = useMemo<ImageSource>(
    () => ({
      load: (path) => {
        const cached = imageCache.current.get(path)
        if (cached) return cached
        const files = new Set(filesRef.current)
        const dirs = [...preambleCtxRef.current.graphicsPaths, ...FIGURE_DIRS]
        let found: string | null = null
        for (const dir of dirs) {
          const base = joinNormal(mainDirRef.current, dir + path)
          for (const ext of ['', '.pdf', '.png', '.jpg', '.jpeg', '.svg']) {
            if (files.has(base + ext)) {
              found = base + ext
              break
            }
          }
          if (found) break
        }
        const promise = found
          ? api.readBinary(found).then((bytes) => {
              if (/\.pdf$/i.test(found!)) return pdfToImageUrl(bytes)
              if (/\.eps$/i.test(found!)) return null
              const type = /\.svg$/i.test(found!) ? 'image/svg+xml' : ''
              return URL.createObjectURL(new Blob([bytes as BlobPart], { type }))
            })
          : Promise.resolve(null)
        imageCache.current.set(path, promise)
        return promise
      }
    }),
    []
  )

  const texlabRef = useRef<TexlabClient | null>(null)
  const tabsRef = useRef<string[]>([])
  tabsRef.current = tabs
  const activeRef = useRef<string | null>(null)
  activeRef.current = active

  // The editor callbacks are created once, so they go through this ref to reach the latest closures.
  const actions = useRef({
    compile: () => {},
    scheduleAutosave: () => {},
    syncToPdf: () => {},
    contextMenu: (_pos: number, _x: number, _y: number) => {},
    outlineChanged: () => {},
    openInclude: (_target: string) => {}
  })

  const manager = useMemo(
    () =>
      new EditorManager({
        onChange: (path, isDirty) => {
          setDirty((prev) => {
            if (prev.has(path) === isDirty) return prev
            const next = new Set(prev)
            if (isDirty) next.add(path)
            else next.delete(path)
            return next
          })
          if (isDirty && !conflictedRef.current.has(path)) {
            actions.current.scheduleAutosave()
          }
          actions.current.outlineChanged()
        },
        onContextMenu: (pos, x, y) => actions.current.contextMenu(pos, x, y),
        onSave: () => actions.current.compile(),
        onCompile: () => actions.current.compile(),
        onSyncToPdf: () => actions.current.syncToPdf(),
        completionSources: () =>
          texlabRef.current?.active ? [snippetSource, serverCompletionSource] : [snippetSource, fallbackSource(() => symbolsRef.current)],
        spellEnabled: () => getPrefs().spellCheck,
        spellLanguage: () => {
          const pref = getPrefs().spellLanguage
          if (pref !== 'auto') return pref
          const path = activeRef.current
          if (!path) return undefined
          if (spellLangs.current.has(path)) return spellLangs.current.get(path)
          return preambleCtxRef.current.language ?? undefined
        }
      }),
    []
  )

  const setEditorMode = useCallback(
    (mode: EditorMode) => {
      setPrefs({ editorMode: mode })
      manager.setVisual(
        mode === 'visual',
        images,
        () => preambleCtxRef.current.macros,
        (target) => actions.current.openInclude(target)
      )
    },
    [images, manager]
  )

  // Lets scripted smoke tests (UNDERLEAF_CAPTURE_JS) reach the editor.
  useEffect(() => {
    Object.assign(window, { __underleaf: { view: manager.view } })
  }, [manager])

  const relPath = useCallback((abs: string) => (abs.startsWith(initial.root + '/') ? abs.slice(initial.root.length + 1) : null), [initial.root])

  const notify = useCallback((message: string, action?: Toast['action']) => {
    const next = { message, action }
    setToast(next)
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast((t) => (t === next ? null : t)), action ? 8000 : 5000)
  }, [])

  const showError = useCallback((err: unknown) => notify(errorMessage(err)), [notify])

  const refreshSymbols = useCallback(async () => {
    // Only the fallback completion needs this; texlab indexes the project itself.
    if (texlabRef.current?.active) return
    symbolsRef.current = await api.getSymbols().catch(() => symbolsRef.current)
  }, [])

  const refreshProjectOutline = useCallback(async () => {
    const items = await api.getProjectOutline().catch(() => null)
    if (items) setProjectOutlineItems(items)
  }, [])

  const refreshPreamble = useCallback(async () => {
    const ctx = await api.getPreambleContext().catch(() => null)
    if (!ctx) return
    const prevLang = preambleCtxRef.current.language
    preambleCtxRef.current = ctx
    manager.refreshVisualMacros()
    if (prevLang !== ctx.language) {
      // Chapter files inheriting project language should re-evaluate spell checking.
      spellLangs.current.clear()
      manager.refreshSpelling()
      const cur = activeRef.current
      if (cur && LATEX_EXT.test(cur)) setActiveSpellLang(ctx.language)
    }
  }, [manager])

  /** Pauses autosave for a file that changed on disk while it has unsaved edits, and shows the banner. */
  const markConflict = useCallback((path: string) => {
    conflictedRef.current = new Set(conflictedRef.current).add(path)
    setConflicted((prev) => (prev.has(path) ? prev : new Set(prev).add(path)))
  }, [])

  /** Serialized, coalescing save queue so concurrent saves never overlap or corrupt saved state. */
  const saveAll = useCallback(async () => {
    window.clearTimeout(autosaveTimer.current)
    if (saveChainRef.current) {
      saveAgainRef.current = true
      await saveChainRef.current
      return
    }
    const run = async () => {
      do {
        saveAgainRef.current = false
        const paths = manager.dirtyPaths().filter((p) => !conflictedRef.current.has(p))
        let wroteAny = false
        let touchedPreamble = false
        for (const path of paths) {
          const docSnapshot = manager.docOf(path)
          if (!docSnapshot) continue
          const content = docSnapshot.toString()
          try {
            if ((await api.writeFile(initial.root, path, content, manager.savedContent(path))) === 'conflict') {
              markConflict(path)
              continue
            }
            manager.markSaved(path, docSnapshot)
            texlabRef.current?.didSave(`${initial.root}/${path}`)
            wroteAny = true
            if (preambleCtxRef.current.files.includes(path)) touchedPreamble = true
          } catch (err) {
            showError(err)
          }
        }
        setDirty(new Set(manager.dirtyPaths()))
        if (wroteAny) {
          void refreshSymbols()
          void refreshProjectOutline()
          if (touchedPreamble) void refreshPreamble()
          // The file watcher ignores the app's own writes, so tell the git panel directly.
          setGitRefresh((n) => n + 1)
        }
      } while (saveAgainRef.current)
    }
    const p = run().finally(() => {
      if (saveChainRef.current === p) saveChainRef.current = null
    })
    saveChainRef.current = p
    await p
  }, [initial.root, manager, markConflict, refreshPreamble, refreshProjectOutline, refreshSymbols, showError])

  /** Saves open files. If some could not be saved, asks before their edits would be lost. */
  const saveOrAsk = useCallback(
    async (paths?: string[]): Promise<boolean> => {
      await saveAll()
      const stuck = manager.dirtyPaths().filter((p) => !paths || paths.includes(p))
      if (!stuck.length) return true
      return new Promise((resolve) =>
        setConfirm({
          title: 'Unsaved changes',
          message: (
            <p>
              Your edits in <b>{stuck.join(', ')}</b> could not be saved, or the file also changed on disk. Continue and lose these edits?
            </p>
          ),
          confirmLabel: 'Discard edits',
          danger: true,
          focusCancel: true,
          onConfirm: () => resolve(true),
          onCancel: () => resolve(false)
        })
      )
    },
    [manager, saveAll]
  )

  /** Builds the document. Automatic builds never cover the PDF with the logs while the user types. */
  const compile = useCallback(async ({ auto = false } = {}) => {
    window.clearTimeout(autocompileTimer.current)
    if (compilingRef.current) {
      pendingCompile.current = { auto: auto && (pendingCompile.current?.auto ?? true) }
      return
    }
    compilingRef.current = true
    setCompiling(true)
    setCompileStage('Starting…')
    try {
      await saveAll()
      const res = await api.compile(activeRef.current ?? undefined, getPrefs().savePdf)
      resultRef.current = res
      errorCursorRef.current = -1
      setResult(res)
      manager.applyCompileDiagnostics(res.entries)
      if (res.status === 'cancelled') return
      // After a failed build this is the last PDF that worked, with the same URL as before.
      setPdfUrl(res.hasPdf || res.pdfOutdated ? await api.getPdfUrl() : null)
      if (res.hasPdf && autoLogs.current) {
        autoLogs.current = false
        setShowLogs(false)
      } else if (!res.hasPdf && !(auto && res.pdfOutdated)) {
        autoLogs.current = true
        setShowLogs(true)
      }
    } catch (err) {
      showError(err)
    } finally {
      compilingRef.current = false
      compileEnded.current = Date.now()
      setCompiling(false)
      setCompileStage(null)
      const next = pendingCompile.current
      pendingCompile.current = null
      if (next) void compile(next)
    }
  }, [manager, saveAll, showError])

  const refresh = useCallback(async () => {
    const next = await api.refreshProject()
    setInfo(next)
    return next
  }, [])

  const openFile = useCallback(
    async (path: string) => {
      try {
        if (IMAGE_EXT.test(path) || BINARY_EXT.test(path)) {
          manager.deactivate()
        } else if (manager.has(path)) {
          manager.activate(path)
        } else {
          manager.open(path, await api.readFile(path))
        }
        setTabs((prev) => (prev.includes(path) ? prev : [...prev, path]))
        setActive(path)
      } catch (err) {
        showError(err)
      }
    },
    [manager, showError]
  )

  const closeTabs = useCallback(
    async (paths: string[], { save: shouldSave = true } = {}) => {
      if (paths.length === 0) return
      if (shouldSave && !(await saveOrAsk(paths))) return
      for (const p of paths) manager.close(p)
      setDirty(new Set(manager.dirtyPaths()))
      setConflicted((prev) => {
        if (!paths.some((p) => prev.has(p))) return prev
        const next = new Set(prev)
        for (const p of paths) next.delete(p)
        return next
      })
      const current = tabsRef.current
      const remaining = current.filter((t) => !paths.includes(t))
      setTabs(remaining)
      const prevActive = activeRef.current
      if (prevActive && !paths.includes(prevActive)) return
      const idx = prevActive ? current.indexOf(prevActive) : -1
      const neighbour = remaining[Math.min(Math.max(idx, 0), remaining.length - 1)]
      if (neighbour) await openFile(neighbour)
      else setActive(null)
    },
    [manager, openFile, saveOrAsk]
  )

  const openAt = useCallback(
    async (file: string, line?: number, column?: number, length?: number) => {
      await openFile(file)
      if (line) manager.goToLine(line, column, length)
    },
    [manager, openFile]
  )

  const jumpTo = useCallback((entry: LogEntry) => entry.file && void openAt(entry.file, entry.line), [openAt])

  const jumpNextError = useCallback(
    (dir: 1 | -1) => {
      const entries = resultRef.current?.entries ?? []
      const errors = entries.filter((e) => e.level === 'error' && e.file)
      const pool = errors.length > 0 ? errors : entries.filter((e) => e.level === 'warning' && e.file)
      if (!pool.length) {
        notify('No errors or warnings in the last build.')
        return
      }
      const next = (errorCursorRef.current + dir + pool.length) % pool.length
      errorCursorRef.current = next
      jumpTo(pool[next])
    },
    [jumpTo, notify]
  )

  const resolveConflict = useCallback(
    async (path: string, action: 'keep' | 'reload') => {
      setConflicted((prev) => {
        const next = new Set(prev)
        next.delete(path)
        return next
      })
      if (action === 'keep') {
        const docSnap = manager.docOf(path)
        if (docSnap) {
          try {
            const content = docSnap.toString()
            await api.writeFile(initial.root, path, content)
            manager.markSaved(path, docSnap)
            texlabRef.current?.didSave(`${initial.root}/${path}`)
            setDirty(new Set(manager.dirtyPaths()))
            notify(`Saved your version of ${path.split('/').pop()}.`)
          } catch (err) {
            showError(err)
          }
        }
      } else if (action === 'reload') {
        const disk = await api.readFile(path).catch(() => null)
        if (disk !== null) {
          manager.forceReloadFromDisk(path, disk)
          setDirty(new Set(manager.dirtyPaths()))
          notify(`Reloaded ${path.split('/').pop()} from disk.`)
        }
      }
    },
    [initial.root, manager, notify, showError]
  )

  // ---- SyncTeX -----------------------------------------------------------------------------

  const syncToPdf = useCallback(async () => {
    const path = activeRef.current
    const cur = manager.cursor()
    if (!path || !cur || !path.endsWith('.tex')) return
    try {
      const boxes = await api.syncForward(path, cur.line, cur.column)
      if (!boxes.length) {
        notify('This place is not in the PDF yet. Recompile and try again.')
        return
      }
      setShowLogs(false)
      setSyncRequest((r) => ({ boxes, seq: (r?.seq ?? 0) + 1 }))
    } catch (err) {
      showError(err)
    }
  }, [manager, notify, showError])

  const syncToCode = useCallback(
    async (page: number, x: number, y: number) => {
      try {
        const hit = await api.syncInverse(page, x, y)
        if (hit) await openAt(hit.file, hit.line, hit.column ? hit.column - 1 : undefined)
        else notify('No text belongs to this spot in the PDF.')
      } catch (err) {
        showError(err)
      }
    },
    [notify, openAt, showError]
  )

  // ---- Settings ----------------------------------------------------------------------------

  const saveProjectSettings = useCallback(
    async (s: ProjectSettings) => {
      const saved = await api.saveSettings(s)
      setInfo((prev) => ({ ...prev, settings: saved }))
      void refreshPreamble()
      void refreshProjectOutline()
      void compile()
    },
    [compile, refreshPreamble, refreshProjectOutline]
  )

  const saveAllSettings = useCallback(
    async (s: ProjectSettings, nextPrefs: Prefs) => {
      const before = getPrefs()
      setPrefs(nextPrefs)
      if (before.spellCheck !== nextPrefs.spellCheck || before.spellLanguage !== nextPrefs.spellLanguage) manager.refreshSpelling()
      if (before.styleHints !== nextPrefs.styleHints) void texlabRef.current?.reconfigure({ chktex: nextPrefs.styleHints })
      const cur = info.settings
      if (
        s.mainFile !== cur.mainFile ||
        s.compiler !== cur.compiler ||
        (s.compileTargetMode ?? 'auto') !== (cur.compileTargetMode ?? 'auto') ||
        Boolean(s.shellEscape) !== Boolean(cur.shellEscape) ||
        Boolean(s.draftMode) !== Boolean(cur.draftMode)
      ) {
        await saveProjectSettings(s)
      }
    },
    [info.settings, manager, saveProjectSettings]
  )

  const allowScript = useCallback(
    async (hash: string) => {
      try {
        await api.trustProject({ rc: hash })
        void compile()
      } catch (err) {
        showError(err)
      }
    },
    [compile, showError]
  )

  const clearCache = useCallback(async () => {
    await api.clearCache()
    void compile()
  }, [compile])

  const leave = useCallback(
    async (next: LeaveTarget) => {
      if (await saveOrAsk()) onLeave(next)
    },
    [onLeave, saveOrAsk]
  )

  // ---- File operations -------------------------------------------------------------------

  const newFile = useCallback(
    (dir: string) =>
      setPrompt({
        title: 'New file',
        label: dir ? `File name (in ${dir}/)` : 'File name',
        initial: 'untitled.tex',
        confirmLabel: 'Create',
        selectStem: true,
        onSubmit: async (name) => {
          const path = joinPath(dir, name)
          await api.createFile(path)
          await refresh()
          await openFile(path)
        }
      }),
    [openFile, refresh]
  )

  /** Fills a project that has no LaTeX files yet from a template. */
  const startFrom = useCallback(
    async (templateId: string) => {
      try {
        const next = await api.addTemplate(templateId)
        setInfo(next)
        void refreshPreamble()
        void refreshProjectOutline()
        await openFile(next.settings.mainFile)
        void compile()
      } catch (err) {
        showError(err)
      }
    },
    [compile, openFile, refreshPreamble, refreshProjectOutline, showError]
  )

  const newFolder = useCallback(
    (dir: string) =>
      setPrompt({
        title: 'New folder',
        label: dir ? `Folder name (in ${dir}/)` : 'Folder name',
        initial: 'figures',
        confirmLabel: 'Create',
        onSubmit: async (name) => {
          await api.createFolder(joinPath(dir, name))
          await refresh()
        }
      }),
    [refresh]
  )

  const upload = useCallback(
    async (dir: string) => {
      try {
        const added = await api.importFiles(dir)
        if (added.length) await refresh()
      } catch (err) {
        showError(err)
      }
    },
    [refresh, showError]
  )

  const movePath = useCallback(
    async (from: string, to: string) => {
      await saveAll()
      await api.renamePath(from, to)
      // Carry open tabs (including everything inside a moved folder) over to the new path.
      const remap = (p: string) => (p === from ? to : p.startsWith(from + '/') ? to + p.slice(from.length) : p)
      for (const t of tabsRef.current) if (remap(t) !== t) manager.rename(t, remap(t))
      setTabs((prev) => prev.map(remap))
      setActive((prev) => (prev ? remap(prev) : prev))
      if (remap(info.settings.mainFile) !== info.settings.mainFile) {
        await saveProjectSettings({ ...info.settings, mainFile: remap(info.settings.mainFile) })
      }
      await refresh()
      void refreshProjectOutline()
    },
    [info.settings, manager, refresh, refreshProjectOutline, saveAll, saveProjectSettings]
  )

  const rename = useCallback(
    (node: FileNode) =>
      setPrompt({
        title: `Rename ${node.type === 'dir' ? 'folder' : 'file'}`,
        label: 'New name',
        initial: node.name,
        confirmLabel: 'Rename',
        selectStem: node.type === 'file',
        onSubmit: async (name) => {
          if (name.includes('/')) throw new Error('Names cannot contain "/". Drag the file onto a folder to move it.')
          if (name !== node.name) await movePath(node.path, joinPath(parentDir(node.path), name))
        }
      }),
    [movePath]
  )

  const remove = useCallback(
    (node: FileNode) =>
      setConfirm({
        title: `Delete ${node.type === 'dir' ? 'folder' : 'file'}`,
        message: (
          <p>
            Move <b>{node.path}</b> to the Trash? You can restore it from the Trash in Finder.
          </p>
        ),
        confirmLabel: 'Move to Trash',
        danger: true,
        focusCancel: true,
        onConfirm: async () => {
          await api.trashPath(node.path)
          await closeTabs(
            tabsRef.current.filter((t) => t === node.path || t.startsWith(node.path + '/')),
            { save: false }
          )
          await refresh()
          void refreshProjectOutline()
        }
      }),
    [closeTabs, refresh, refreshProjectOutline]
  )

  const dropExternal = useCallback(
    async (dir: string, files: File[]) => {
      try {
        const sources = files.map((f) => api.getPathForFile(f)).filter(Boolean)
        const added = await api.importFiles(dir, sources)
        if (added.length) await refresh()
      } catch (err) {
        showError(err)
      }
    },
    [refresh, showError]
  )

  const treeContextMenu = useCallback(
    (node: FileNode | null, x: number, y: number) => {
      const dir = node ? (node.type === 'dir' ? node.path : parentDir(node.path)) : ''
      const items: MenuItem[] = []
      if (node?.type === 'file' && node.path.endsWith('.tex') && node.path !== info.settings.mainFile) {
        items.push({ label: 'Set as main document', onSelect: () => void saveProjectSettings({ ...info.settings, mainFile: node.path }) })
      }
      items.push(
        { label: 'New file…', onSelect: () => newFile(dir), separatorBefore: items.length > 0 },
        { label: 'New folder…', onSelect: () => newFolder(dir) },
        { label: 'Add files from your Mac…', onSelect: () => void upload(dir) }
      )
      if (node) {
        items.push(
          { label: 'Rename…', onSelect: () => rename(node), separatorBefore: true },
          { label: 'Show in Finder', onSelect: () => void api.revealInFinder(node.path) },
          { label: 'Delete…', onSelect: () => remove(node), danger: true, separatorBefore: true }
        )
      }
      setMenu({ x, y, items })
    },
    [info.settings, newFile, newFolder, remove, rename, saveProjectSettings, upload]
  )

  const tabContextMenu = useCallback(
    (path: string, x: number, y: number) => {
      const others = tabsRef.current.filter((t) => t !== path)
      setMenu({
        x,
        y,
        items: [
          { label: 'Close', onSelect: () => void closeTabs([path]) },
          { label: 'Close others', disabled: others.length === 0, onSelect: () => void closeTabs(others) },
          { label: 'Close all', onSelect: () => void closeTabs([...tabsRef.current]) },
          {
            label: 'Copy path',
            separatorBefore: true,
            onSelect: () => {
              void navigator.clipboard.writeText(path)
              notify(`Copied ${path}`)
            }
          },
          { label: 'Show in Finder', onSelect: () => void api.revealInFinder(path) }
        ]
      })
    },
    [closeTabs, notify]
  )

  const editorContextMenu = async (pos: number, x: number, y: number) => {
    const view = manager.view
    const items: MenuItem[] = []
    const curPath = activeRef.current
    const isLatexFile = !!curPath && LATEX_EXT.test(curPath)
    const pref = getPrefs().spellLanguage
    const lang = pref === 'auto' ? (spellLangs.current.get(curPath ?? '') ?? preambleCtxRef.current.language ?? null) : pref
    const typo = getPrefs().spellCheck && isLatexFile ? misspelledWordAt(view, pos, lang) : null
    const suggestions = typo ? (await api.spellSuggest(typo.word, lang).catch(() => [])).slice(0, 6) : []
    if (typo) {
      for (const s of suggestions) {
        items.push({ label: s, onSelect: () => view.dispatch({ changes: { from: typo.from, to: typo.to, insert: s }, selection: { anchor: typo.from + s.length } }) })
      }
      if (!suggestions.length) items.push({ label: 'No spelling suggestions', onSelect: () => {}, disabled: true })
      items.push(
        {
          label: `Add “${typo.word}” to dictionary`,
          separatorBefore: true,
          onSelect: async () => {
            await api.spellLearn(typo.word)
            forgetWord(typo.word)
            manager.refreshSpelling()
          }
        },
        {
          label: 'Ignore for this session',
          onSelect: () => {
            ignoreWord(typo.word)
            manager.refreshSpelling()
          }
        }
      )
    }
    const sel = view.state.selection.main
    items.push(
      {
        label: 'Cut',
        separatorBefore: items.length > 0,
        disabled: sel.empty,
        onSelect: () => {
          void navigator.clipboard.writeText(view.state.sliceDoc(sel.from, sel.to))
          view.dispatch({ changes: { from: sel.from, to: sel.to, insert: '' } })
        }
      },
      { label: 'Copy', disabled: sel.empty, onSelect: () => void navigator.clipboard.writeText(view.state.sliceDoc(sel.from, sel.to)) },
      {
        label: 'Paste',
        onSelect: async () => {
          const text = await navigator.clipboard.readText()
          view.dispatch(view.state.replaceSelection(text))
          view.focus()
        }
      }
    )
    if (curPath?.endsWith('.tex')) {
      items.push({ label: 'Show in PDF', separatorBefore: true, onSelect: () => void syncToPdf() })
      if (texlabRef.current?.active) {
        items.push(
          { label: 'Go to definition', onSelect: () => jumpToDefinition(view) },
          { label: 'Find references', onSelect: () => findReferences(view) },
          { label: 'Rename symbol…', onSelect: () => renameSymbol(view) }
        )
      }
    }
    setMenu({ x, y, items })
  }

  const scheduleAutocompile = useCallback(() => {
    if (!getPrefs().autoCompile) return
    window.clearTimeout(autocompileTimer.current)
    autocompileTimer.current = window.setTimeout(() => void compile({ auto: true }), AUTOCOMPILE_MS)
  }, [compile])

  const stopCompile = useCallback(() => {
    // Also forget builds that typing has queued up, or stopping would only start the next one.
    pendingCompile.current = null
    window.clearTimeout(autocompileTimer.current)
    void api.stopCompile()
  }, [])

  const toggleLogs = useCallback(() => {
    autoLogs.current = false
    setShowLogs((v) => !v)
  }, [])

  actions.current = {
    compile: () => void compile(),
    scheduleAutosave: () => {
      window.clearTimeout(autosaveTimer.current)
      autosaveTimer.current = window.setTimeout(() => void saveAll(), AUTOSAVE_MS)
      const path = activeRef.current
      if (path && affectsBuild(path, resultRef.current)) scheduleAutocompile()
    },
    syncToPdf: () => void syncToPdf(),
    contextMenu: (pos, x, y) => void editorContextMenu(pos, x, y),
    outlineChanged: () => {
      window.clearTimeout(outlineTimer.current)
      outlineTimer.current = window.setTimeout(() => {
        const path = activeRef.current
        setFileOutline(path?.endsWith('.tex') ? findOutline(manager.content(path) ?? '') : [])
      }, 300)
    },
    openInclude: (target: string) => {
      const files = new Set(filesRef.current)
      const cleaned = target.trim().replace(/^["']|["']$/g, '')
      if (!cleaned) return
      const dirs = [mainDirRef.current, activeRef.current ? parentDir(activeRef.current) : '']
      const exts = /\.[A-Za-z0-9]+$/.test(cleaned) ? [''] : ['.tex', '']
      for (const dir of dirs) {
        for (const ext of exts) {
          const cand = joinNormal(dir, cleaned + ext)
          if (files.has(cand)) {
            void openFile(cand)
            return
          }
        }
      }
      notify(`Could not find "${cleaned}" in this project.`)
    }
  }

  // ---- Lifecycle -------------------------------------------------------------------------

  useEffect(() => {
    if (getPrefs().editorMode === 'visual') {
      manager.setVisual(
        true,
        images,
        () => preambleCtxRef.current.macros,
        (target) => actions.current.openInclude(target)
      )
    }
    void refreshPreamble()
    void refreshProjectOutline()

    // Restore the tabs from the last session, or start with the main document.
    const saved = load<string[]>(`tabs:${initial.root}`, []).filter((t) => treeHas(initial.tree, t))
    const activeSaved = load<string | null>(`active:${initial.root}`, null)
    const toOpen = saved.length ? saved : treeHas(initial.tree, initial.settings.mainFile) ? [initial.settings.mainFile] : []
    ;(async () => {
      for (const t of toOpen) await openFile(t)
      const first = activeSaved && toOpen.includes(activeSaved) ? activeSaved : toOpen[0]
      if (first) await openFile(first)
      // After the tabs, so the document that was open last is the one that gets built.
      // A project without any LaTeX file shows how to start one instead of an error.
      if (initial.texFiles.length) void compile()
    })()

    const unsubStage = api.onCompileStage((e) => setCompileStage(e.stage))

    const texlab = new TexlabClient(
      initial.root,
      (abs, diagnostics) => {
        const rel = relPath(abs)
        if (rel) manager.applyLspDiagnostics(rel, diagnostics)
      },
      async (abs) => {
        const rel = relPath(abs)
        if (!rel) return null
        await openFile(rel)
        return manager.view
      },
      () => {
        // Restart after a crash, but fall back to the built-in completion if it keeps happening.
        manager.setLanguageServer(null)
        if (restarts++ < 2) startTexlab()
        else {
          setLspStatus({ available: false, error: 'texlab stopped unexpectedly. Reopen the project to start it again.' })
          void refreshSymbols()
        }
      }
    )
    texlabRef.current = texlab
    let restarts = 0
    const startTexlab = () =>
      void texlab.start({ chktex: getPrefs().styleHints }).then((status) => {
        if (texlabRef.current !== texlab) return
        setLspStatus(status)
        if (status.available) manager.setLanguageServer((path) => texlab.extensionFor(`${initial.root}/${path}`))
        else void refreshSymbols()
      })
    startTexlab()

    return () => {
      unsubStage()
      window.clearTimeout(autosaveTimer.current)
      window.clearTimeout(autocompileTimer.current)
      window.clearTimeout(outlineTimer.current)
      window.clearTimeout(toastTimer.current)
      clearImageCache()
      texlab.stop()
      texlabRef.current = null
      manager.setLanguageServer(null)
      manager.destroy()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    actions.current.outlineChanged()
    // Detect the language of a newly opened LaTeX document once, falling back to project preamble
    // language and (for sparse cover/root files) prose from the first \input-ted chapter files.
    if (active && LATEX_EXT.test(active)) {
      if (prefs.spellLanguage !== 'auto') {
        setActiveSpellLang(prefs.spellLanguage)
        return
      }
      if (spellLangs.current.has(active)) {
        setActiveSpellLang(spellLangs.current.get(active))
      } else {
        let cancelled = false
        ;(async () => {
          const content = manager.content(active) ?? ''
          const declared = documentLanguage(content) ?? preambleCtxRef.current.language
          if (declared) {
            if (cancelled) return
            spellLangs.current.set(active, declared)
            if (activeRef.current === active) {
              setActiveSpellLang(declared)
              manager.refreshSpelling()
            }
            return
          }
          let sample = proseSample(content)
          // Cover-page / root files with sparse prose (< 40 words) often have German author/company
          // names while the actual thesis chapters live in \input{...}; sample those chapters too.
          if (sample.split(/\s+/).filter(Boolean).length < 40) {
            const includes = findStructureEvents(content).filter((e) => e.kind === 'include')
            const files = new Set(filesRef.current)
            const parts = sample ? [sample] : []
            let totalWords = sample.split(/\s+/).filter(Boolean).length
            for (const inc of includes.slice(0, 4)) {
              const cleaned = inc.target.replace(/^["']|["']$/g, '')
              const baseDir = inc.cmd === 'subfile' ? parentDir(active) : mainDirRef.current
              const candidates = /\.[A-Za-z0-9]+$/.test(cleaned) ? [cleaned] : [`${cleaned}.tex`, cleaned]
              const found = candidates.map((c) => joinNormal(baseDir, c)).find((c) => files.has(c))
              if (!found) continue
              const incText = await api.readFile(found).catch(() => null)
              if (!incText) continue
              const incSample = proseSample(incText, 200)
              if (incSample) {
                parts.push(incSample)
                totalWords += incSample.split(/\s+/).filter(Boolean).length
                if (totalWords >= 120) break
              }
            }
            sample = parts.join(' ').trim()
          }
          if (cancelled) return
          const wordCount = sample.split(/\s+/).filter(Boolean).length
          const lang = wordCount >= 5 ? await api.spellDetect(sample).catch(() => null) : null
          if (cancelled) return
          spellLangs.current.set(active, lang)
          if (activeRef.current === active) {
            setActiveSpellLang(lang)
            manager.refreshSpelling()
          }
        })()
        return () => {
          cancelled = true
        }
      }
    } else {
      setActiveSpellLang(null)
    }
  }, [active, manager, prefs.spellLanguage])

  useEffect(() => {
    save(`tabs:${info.root}`, tabs)
    save(`active:${info.root}`, active)
  }, [info.root, tabs, active])

  useEffect(() => save('sidebarVisible', sidebarVisible), [sidebarVisible])
  useEffect(() => save('sidebarWidth', sidebarW), [sidebarW])
  useEffect(() => save('editorFraction', editorFrac), [editorFrac])
  useEffect(() => save('sidebarTab', sidebarTab), [sidebarTab])
  useEffect(() => save('outlineOpen', outlineOpen), [outlineOpen])

  // External file changes: never clobber dirty buffers; surface a conflict banner instead.
  useEffect(
    () =>
      api.onFsChange(async (e) => {
        clearImageCache()
        // Figures or chapters changed by another program. Changes made by the build itself don't count.
        const changed = e.kind === 'file' ? [e.path] : e.paths
        const builtJustNow = compilingRef.current || Date.now() - compileEnded.current < 1000
        if (!builtJustNow && changed.some((p) => resultRef.current?.inputs?.includes(p) || BIB_EXT.test(p))) scheduleAutocompile()
        const handleDiskFile = async (path: string) => {
          if (!manager.has(path)) return
          const content = await api.readFile(path).catch(() => null)
          if (content === null) return
          const status = manager.reloadFromDisk(path, content)
          if (status === 'conflict') markConflict(path)
        }

        if (e.kind === 'file') {
          await handleDiskFile(e.path)
          if (preambleCtxRef.current.files.includes(e.path)) void refreshPreamble()
          void refreshProjectOutline()
          setGitRefresh((n) => n + 1)
          return
        }
        const next = await refresh()
        setGitRefresh((n) => n + 1)
        void refreshSymbols()
        void refreshProjectOutline()
        void refreshPreamble()
        // Editors that save atomically only produce "rename" events, so re-read open files too.
        const gone: string[] = []
        for (const t of tabsRef.current) {
          if (!treeHas(next.tree, t)) {
            if (!manager.isDirty(t)) gone.push(t)
          } else if (manager.has(t)) {
            await handleDiskFile(t)
          }
        }
        if (gone.length) await closeTabs(gone, { save: false })
      }),
    [clearImageCache, closeTabs, manager, markConflict, refresh, refreshPreamble, refreshProjectOutline, refreshSymbols, scheduleAutocompile]
  )

  const exportPdf = useCallback(async () => {
    try {
      const dest = await api.exportPdf()
      if (dest) notify(`Saved ${dest.split('/').pop()}`)
    } catch (err) {
      showError(err)
    }
  }, [notify, showError])

  const savePdfNow = useCallback(async () => {
    try {
      const { path: saved, outdated } = await api.savePdfNow()
      notify(outdated ? `Saved ${saved} from the last build that worked.` : `Saved ${saved}`, {
        label: 'Show in Finder',
        run: () => void api.revealInFinder(saved).catch(showError)
      })
      void refresh()
      setGitRefresh((n) => n + 1)
    } catch (err) {
      showError(err)
    }
  }, [notify, refresh, showError])

  const handleSetSpellLanguage = useCallback(
    (lang: string) => {
      setPrefs({ spellLanguage: lang })
      if (lang === 'auto') spellLangs.current.clear()
      manager.refreshSpelling()
    },
    [manager]
  )

  useEffect(
    () =>
      api.onMenu((cmd: MenuCommand) => {
        // One dialog at a time. Saving still works, and a project opened from Finder is never ignored.
        if (dialogOpen() && !['save', 'compile', 'open-pending'].includes(cmd)) return
        switch (cmd) {
          case 'compile': {
            // Do not hijack Cmd+Enter when typing a Git commit message.
            if (document.activeElement?.classList.contains('git-message')) {
              const btn = document.querySelector<HTMLButtonElement>('[data-git-commit="true"]')
              btn?.click()
              return
            }
            void compile()
            break
          }
          case 'save':
            void compile()
            break
          case 'close-tab':
            if (activeRef.current) void closeTabs([activeRef.current])
            else void leave('home')
            break
          case 'quick-open':
            setQuickOpen(true)
            break
          case 'toggle-sidebar':
            setSidebarVisible((v) => !v)
            break
          case 'mode-code':
            setEditorMode('code')
            break
          case 'mode-visual':
            setEditorMode('visual')
            break
          case 'find':
            // The PDF and the editor handle ⌘F themselves, so this is the menu, or another field.
            if (document.activeElement?.closest('.pdf-pane')) {
              setShowLogs(false)
              setPdfSearchSeq((n) => n + 1)
            } else if (activeRef.current && manager.has(activeRef.current)) openSearchPanel(manager.view)
            break
          case 'toggle-visual':
            setEditorMode(getPrefs().editorMode === 'visual' ? 'code' : 'visual')
            break
          case 'next-error':
            jumpNextError(1)
            break
          case 'prev-error':
            jumpNextError(-1)
            break
          case 'pdf-search':
            setShowLogs(false)
            setPdfSearchSeq((n) => n + 1)
            break
          case 'new-file':
            newFile(active ? parentDir(active) : '')
            break
          case 'settings':
            setSettingsOpen(true)
            break
          case 'toggle-logs':
            toggleLogs()
            break
          case 'toggle-outline':
            setSidebarVisible(true)
            setSidebarTab('files')
            setOutlineOpen((v) => !v)
            break
          case 'search':
            setSidebarVisible(true)
            setSidebarTab('search')
            setSearchFocus((n) => n + 1)
            break
          case 'git':
            setSidebarVisible(true)
            setSidebarTab('git')
            break
          case 'word-count':
            void saveAll().then(() => setWordCountOpen(true))
            break
          case 'export-pdf':
            void exportPdf()
            break
          case 'sync-to-pdf':
            void syncToPdf()
            break
          case 'zoom-in':
          case 'zoom-out':
          case 'zoom-fit':
            setZoomRequest((z) => ({ kind: cmd.slice(5) as ZoomRequest['kind'], seq: (z?.seq ?? 0) + 1 }))
            break
          case 'close-project':
            void leave('home')
            break
          case 'open-project':
            void leave('open')
            break
          case 'new-project':
            void leave('new')
            break
          case 'open-pending':
            void leave('pending')
            break
        }
      }),
    [active, closeTabs, compile, exportPdf, jumpNextError, leave, newFile, saveAll, setEditorMode, syncToPdf, toggleLogs]
  )

  // Window keyboard shortcuts: tab cycling (Ctrl+Tab, Cmd+Shift+[/]) & Alt+V visual toggle.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const list = tabsRef.current
      if (e.ctrlKey && e.key === 'Tab' && list.length > 1) {
        e.preventDefault()
        const idx = activeRef.current ? list.indexOf(activeRef.current) : 0
        const next = list[(idx + (e.shiftKey ? -1 : 1) + list.length) % list.length]
        void openFile(next)
        return
      }
      if (e.metaKey && e.shiftKey && (e.key === '[' || e.key === ']' || e.key === '{' || e.key === '}') && list.length > 1) {
        e.preventDefault()
        const dir = e.key === '[' || e.key === '{' ? -1 : 1
        const idx = activeRef.current ? list.indexOf(activeRef.current) : 0
        const next = list[(idx + dir + list.length) % list.length]
        void openFile(next)
        return
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyV') {
        const tag = (document.activeElement as HTMLElement | null)?.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA') return
        e.preventDefault()
        setEditorMode(getPrefs().editorMode === 'visual' ? 'code' : 'visual')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [openFile, setEditorMode])

  // Clean main-process close flush handshake (does not break Cmd+R reload).
  useEffect(
    () =>
      api.onCloseRequest(() => {
        api.holdClose()
        void saveOrAsk().then((ok) => ok && api.confirmClose())
      }),
    [saveOrAsk]
  )

  // ---- Layout ------------------------------------------------------------------------------

  const dragSidebar = useCallback((x: number) => {
    const left = bodyRef.current?.getBoundingClientRect().left ?? 0
    const room = (bodyRef.current?.clientWidth ?? 0) - 2 * (MIN_PANE + SPLITTER_W)
    setSidebarW(Math.max(MIN_SIDEBAR, Math.min(MAX_SIDEBAR, room, x - left)))
  }, [])

  const dragEditor = useCallback(
    (x: number) => {
      const rect = bodyRef.current?.getBoundingClientRect()
      if (!rect) return
      const offset = sidebarVisible ? sidebarW + SPLITTER_W : 0
      const avail = rect.width - offset - SPLITTER_W
      setEditorFrac(clampEditorShare((x - rect.left - offset) / avail, avail))
    },
    [sidebarVisible, sidebarW]
  )

  const figureImages = useMemo(
    () => allFiles.filter((f) => FIGURE_EXT.test(f)).map((f) => relativeTo(mainDir, f)),
    [allFiles, mainDir]
  )

  const handleUploadImage = useCallback(async () => {
    const dir = hasDir(treeRef.current, 'figures') ? 'figures' : mainDirRef.current
    const added = await api.importFiles(dir).catch((err) => (showError(err), [] as string[]))
    if (!added.length) return null
    await refresh()
    return relativeTo(mainDirRef.current, added[0])
  }, [refresh, showError])

  const sidebarButton = (tab: SidebarTab, Icon: typeof FilesIcon, title: string) => (
    <button
      className={`sidebar-tab${sidebarTab === tab ? ' active' : ''}`}
      title={title}
      aria-pressed={sidebarTab === tab}
      onClick={() => {
        setSidebarTab(tab)
        if (tab === 'search') setSearchFocus((n) => n + 1)
        if (tab === 'git') setGitRefresh((n) => n + 1)
      }}
    >
      <Icon size={17} />
    </button>
  )

  // The minimums keep both panes usable when the window shrinks after they were dragged.
  const panes = `minmax(${MIN_PANE}px, ${editorFrac}fr) ${SPLITTER_W}px minmax(${MIN_PANE}px, ${1 - editorFrac}fr)`
  const gridTemplateColumns = sidebarVisible ? `minmax(${MIN_SIDEBAR}px, ${sidebarW}px) ${SPLITTER_W}px ${panes}` : panes

  return (
    <div className="workspace">
      <header className="titlebar">
        <div className="titlebar-left">
          <button className="titlebar-btn" title="All projects" onClick={() => void leave('home')}>
            <HomeIcon size={16} />
          </button>
          <button className={`titlebar-btn${sidebarVisible ? ' active' : ''}`} title={`${sidebarVisible ? 'Hide' : 'Show'} the sidebar (⌃⌘S)`} aria-pressed={sidebarVisible} onClick={() => setSidebarVisible((v) => !v)}>
            <SidebarIcon size={16} />
          </button>
          <button className="titlebar-btn" title="Settings (⌘,)" onClick={() => setSettingsOpen(true)}>
            <SettingsIcon size={16} />
          </button>
          <button className="titlebar-btn" title="Word count (⇧⌘C)" onClick={() => void saveAll().then(() => setWordCountOpen(true))}>
            <TextIcon size={16} />
          </button>
        </div>
        <button className="titlebar-title" onClick={() => setQuickOpen(true)} title="Go to a file or section (⌘P)">
          <LeafIcon size={15} />
          <span>{info.name}</span>
        </button>
        <div className="titlebar-right">
          <span className="titlebar-meta">
            {result?.mainFile ?? info.settings.mainFile} ·{' '}
            {info.settings.compiler === 'auto'
              ? result?.compiler
                ? `Auto · ${{ pdflatex: 'pdfLaTeX', xelatex: 'XeLaTeX', lualatex: 'LuaLaTeX' }[result.compiler]}`
                : 'Auto'
              : { pdflatex: 'pdfLaTeX', xelatex: 'XeLaTeX', lualatex: 'LuaLaTeX' }[result?.compiler ?? info.settings.compiler]}
          </span>
        </div>
      </header>

      {result?.blockedScript && result.blockedScript.hash !== hiddenScript && (
        <div className="conflict-banner trust-banner" role="alert">
          <WarningIcon size={15} />
          <span className="conflict-text">
            This project has its own build script (<b>{result.blockedScript.file}</b>), which can run any program on your Mac. It was skipped.
            Allow it only if you trust where the project came from.
          </span>
          <div className="conflict-actions">
            <button className="btn btn-small" onClick={() => void openFile(joinPath(parentDir(result.mainFile), result.blockedScript!.file))}>
              Show script
            </button>
            <button className="btn btn-small" onClick={() => setHiddenScript(result.blockedScript!.hash)}>
              Keep skipping
            </button>
            <button className="btn btn-small" onClick={() => void allowScript(result.blockedScript!.hash)}>
              Allow and recompile
            </button>
          </div>
        </div>
      )}

      <div className="workspace-body" ref={bodyRef} style={{ gridTemplateColumns }}>
        {sidebarVisible && (
          <>
            <aside className="app-sidebar">
              <nav className="sidebar-tabs">
                {sidebarButton('files', FilesIcon, 'Files and outline')}
                {sidebarButton('search', SearchIcon, 'Find in all files (⇧⌘F)')}
                {sidebarButton('git', GitIcon, 'Versions (⇧⌘G)')}
              </nav>
              <div className="sidebar-content" style={{ display: sidebarTab === 'files' ? 'flex' : 'none' }}>
                <FileTree
                  tree={info.tree}
                  activePath={active}
                  mainFile={info.settings.mainFile}
                  dirty={dirty}
                  onOpen={(p) => void openFile(p)}
                  onContextMenu={treeContextMenu}
                  onNewFile={newFile}
                  onNewFolder={newFolder}
                  onUpload={(d) => void upload(d)}
                  onRename={rename}
                  onDelete={remove}
                  onMove={(from, toDir) => void movePath(from, joinPath(toDir, from.split('/').pop()!)).catch(showError)}
                  onDropExternal={(d, files) => void dropExternal(d, files)}
                />
                <Outline
                  manager={manager}
                  activeFile={active}
                  fileItems={fileOutline}
                  projectItems={projectOutlineItems}
                  open={outlineOpen}
                  onToggle={() => setOutlineOpen((v) => !v)}
                  onJump={(file, line) => void openAt(file, line)}
                />
              </div>
              {sidebarTab === 'search' && (
                <div className="sidebar-content">
                  <SearchPanel
                    focusSeq={searchFocus}
                    getDirtyOverrides={() => manager.dirtyContents()}
                    beforeReplace={async () => {
                      await saveAll()
                      const unsaved = manager.dirtyPaths()
                      if (unsaved.length) throw new Error(`Save or resolve ${unsaved.join(', ')} first.`)
                    }}
                    onOpenMatch={(file, line, column, length) => void openAt(file, line, column, length)}
                    onReplaced={async (files) => {
                      for (const f of files) {
                        if (manager.has(f)) {
                          const fresh = await api.readFile(f).catch(() => null)
                          if (fresh !== null) manager.forceReloadFromDisk(f, fresh)
                        }
                      }
                      notify(`Replaced in ${files.length} file${files.length === 1 ? '' : 's'}.`)
                    }}
                    confirmReplace={(count, files, run) =>
                      setConfirm({
                        title: 'Replace all',
                        message: (
                          <p>
                            Replace {count} match{count === 1 ? '' : 'es'} in {files} file{files === 1 ? '' : 's'}? To go back, use Undo in each file.
                          </p>
                        ),
                        confirmLabel: 'Replace all',
                        onConfirm: run
                      })
                    }
                  />
                </div>
              )}
              {sidebarTab === 'git' && (
                <div className="sidebar-content">
                  <GitPanel
                    refreshSeq={gitRefresh}
                    beforeCommit={saveAll}
                    onShowDiff={setDiffPath}
                    onNotify={notify}
                    onConfirmDiscard={(path, run) =>
                      setConfirm({
                        title: 'Undo all changes in this file?',
                        message: (
                          <p>
                            <b>{path}</b> goes back to the last version you saved here, or is removed if there is none. What it contains now is moved to the Trash.
                          </p>
                        ),
                        confirmLabel: 'Undo changes',
                        danger: true,
                        focusCancel: true,
                        onConfirm: run
                      })
                    }
                    onDiscarded={async (path) => {
                      if (manager.has(path)) {
                        const fresh = await api.readFile(path).catch(() => null)
                        if (fresh !== null) manager.forceReloadFromDisk(path, fresh)
                        else await closeTabs([path], { save: false })
                      }
                      await refresh()
                    }}
                  />
                </div>
              )}
            </aside>
            <Splitter onDrag={dragSidebar} onDoubleClick={() => setSidebarW(240)} />
          </>
        )}
        <EditorPane
          manager={manager}
          tabs={tabs}
          active={active}
          dirty={dirty}
          conflicted={conflicted}
          onSelect={(p) => void openFile(p)}
          onClose={(p) => void closeTabs([p])}
          onTabContextMenu={tabContextMenu}
          onResolveConflict={(p, action) => void resolveConflict(p, action)}
          onReveal={(p) => void api.revealInFinder(p)}
          empty={info.texFiles.length === 0}
          onUseTemplate={() => setPickTemplate(true)}
          onCreateMain={() => void startFrom('article')}
          toolbar={
            <EditorToolbar
              manager={manager}
              mode={prefs.editorMode}
              images={figureImages}
              onModeChange={setEditorMode}
              onUploadImage={handleUploadImage}
            />
          }
        />
        <Splitter onDrag={dragEditor} onDoubleClick={() => setEditorFrac(0.5)} />
        <PdfPane
          pdfUrl={pdfUrl}
          compiling={compiling}
          compileStage={compileStage}
          result={result}
          showLogs={showLogs}
          zoomRequest={zoomRequest}
          syncRequest={syncRequest}
          pdfSearchSeq={pdfSearchSeq}
          draftMode={Boolean(info.settings.draftMode)}
          onCompile={() => void compile()}
          onStop={stopCompile}
          onClearCache={() => void clearCache()}
          onOpenSettings={() => setSettingsOpen(true)}
          onSavePdfNow={() => void savePdfNow()}
          onToggleLogs={toggleLogs}
          onJump={jumpTo}
          onOpenExternal={() => void api.openPdfExternally().catch(showError)}
          onSyncToPdf={() => void syncToPdf()}
          onSyncToCode={(page, x, y) => void syncToCode(page, x, y)}
        />
      </div>

      <StatusBar
        manager={manager}
        compiler={info.settings.compiler}
        draftMode={Boolean(info.settings.draftMode)}
        shellEscape={Boolean(info.settings.shellEscape)}
        lspStatus={lspStatus}
        spellLang={activeSpellLang}
        compiling={compiling}
        compileStage={compileStage}
        result={result}
        onOpenWordCount={() => void saveAll().then(() => setWordCountOpen(true))}
        onOpenSettings={() => setSettingsOpen(true)}
        onToggleLogs={toggleLogs}
        onSetSpellLanguage={handleSetSpellLanguage}
      />

      {prompt && <PromptDialog req={prompt} onClose={() => setPrompt(null)} />}
      {menu && <ContextMenu req={menu} onClose={() => setMenu(null)} />}
      {quickOpen && (
        <QuickOpen
          files={allFiles}
          outline={projectOutlineItems}
          onSelect={(file, line) => void openAt(file, line)}
          onClose={() => setQuickOpen(false)}
        />
      )}
      {settingsOpen && (
        <SettingsDialog settings={info.settings} texFiles={info.texFiles} lspStatus={lspStatus} onSave={saveAllSettings} onClose={() => setSettingsOpen(false)} />
      )}
      {wordCountOpen && <WordCountDialog onClose={() => setWordCountOpen(false)} />}
      {diffPath && <DiffDialog path={diffPath} onClose={() => setDiffPath(null)} />}
      {pickTemplate && (
        <TemplateDialog
          title="Start from a template"
          confirmLabel="Use this template"
          onClose={() => setPickTemplate(false)}
          onPick={(id) => {
            setPickTemplate(false)
            void startFrom(id)
          }}
        />
      )}
      {/* Last, so a question about unsaved work is always on top. */}
      {confirm && <ConfirmDialog req={confirm} onClose={() => setConfirm(null)} />}
      {toast && (
        <div className="toast" role="alert" onClick={() => setToast(null)}>
          {toast.message}
          {toast.action && (
            <button className="toast-action" onClick={toast.action.run}>
              {toast.action.label}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
