import { setDiagnostics, type Diagnostic } from '@codemirror/lint'
import { Compartment, EditorState, StateEffect, StateField, Text, type Extension, type TransactionSpec } from '@codemirror/state'
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view'
import type { LogEntry } from '@shared/types'
import type { LspDiagnostic } from '../lsp/texlab'
import { baseExtensions, type EditorHooks, type EditorSyntax } from './latex'
import { refreshSpelling } from './spell'
import { initialCursor, refreshVisualMacros, visualEditor } from './visual/visual'
import type { ImageSource } from './visual/widgets'

interface Doc {
  state: EditorState
  savedDoc: Text
  scrollTop: number
}

export interface CursorSnapshot {
  path: string | null
  line: number
  col: number
  selectionFrom: number
  selectionTo: number
  docVersion: number
}

const flashEffect = StateEffect.define<number | null>()
const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes)
    for (const e of tr.effects) {
      if (e.is(flashEffect)) {
        deco = e.value === null ? Decoration.none : Decoration.set([Decoration.line({ class: 'cm-flash-line' }).range(e.value)])
      }
    }
    return deco
  },
  provide: (f) => EditorView.decorations.from(f)
})

export const LATEX_EXT = /\.(tex|sty|cls|ltx|dtx|bbx|cbx|tikz)$/i
export const BIB_EXT = /\.bib$/i

/** Each document holds its language-server connection in this compartment, so it can be attached later. */
const lspCompartment = new Compartment()
/** The visual editor layer, switched on and off for all LaTeX documents at once. */
const visualCompartment = new Compartment()

export interface ManagerCallbacks extends EditorHooks {
  onChange: (path: string, dirty: boolean) => void
  onContextMenu: (pos: number, x: number, y: number) => void
}

/**
 * Owns the single CodeMirror view and one EditorState per open file, so that
 * switching tabs keeps undo history, selection and scroll position.
 */
export class EditorManager {
  readonly view: EditorView
  private docs = new Map<string, Doc>()
  private active: string | null = null
  private latexExt: Extension[]
  private bibExt: Extension[]
  private plainExt: Extension[]
  private compileEntries: LogEntry[] = []
  private lspDiagnostics = new Map<string, LspDiagnostic[]>()
  private lspFor: (path: string) => Extension = () => []
  private visual: Extension = []
  private visualEnabled = false
  private cursorListeners = new Set<() => void>()
  private docVersion = 0
  private cursorSnap: CursorSnapshot = { path: null, line: 1, col: 1, selectionFrom: 0, selectionTo: 0, docVersion: 0 }
  private flashTimer?: number

  constructor(private callbacks: ManagerCallbacks) {
    const listener = EditorView.updateListener.of((u) => {
      if (!this.active) return
      if (u.docChanged) {
        this.docVersion++
        const doc = this.docs.get(this.active)
        if (doc) this.callbacks.onChange(this.active, !u.state.doc.eq(doc.savedDoc))
      }
      if (u.docChanged || u.selectionSet) {
        this.emitCursor(u.state)
      }
    })
    const contextMenu = EditorView.domEventHandlers({
      contextmenu: (e, view) => {
        const pos = view.posAtCoords({ x: e.clientX, y: e.clientY })
        if (pos === null) return false
        e.preventDefault()
        // Right-clicking outside the selection moves the cursor there, as in other editors.
        const sel = view.state.selection.main
        if (pos < sel.from || pos > sel.to) view.dispatch({ selection: { anchor: pos } })
        this.callbacks.onContextMenu(pos, e.clientX, e.clientY)
        return true
      }
    })
    const common = [flashField, listener, contextMenu, lspCompartment.of([]), visualCompartment.of([])]
    this.latexExt = [...baseExtensions(callbacks, 'latex'), ...common]
    this.bibExt = [...baseExtensions(callbacks, 'bibtex'), ...common]
    this.plainExt = [...baseExtensions(callbacks, 'plain'), ...common]
    this.view = new EditorView({ state: EditorState.create({ doc: '', extensions: this.latexExt }) })
  }

  subscribeCursor = (cb: () => void): (() => void) => {
    this.cursorListeners.add(cb)
    return () => this.cursorListeners.delete(cb)
  }

  getCursorSnapshot = (): CursorSnapshot => this.cursorSnap

  private emitCursor(state: EditorState): void {
    const sel = state.selection.main
    const line = state.doc.lineAt(sel.head)
    const col = sel.head - line.from + 1
    const prev = this.cursorSnap
    if (
      prev.path === this.active &&
      prev.line === line.number &&
      prev.col === col &&
      prev.selectionFrom === sel.from &&
      prev.selectionTo === sel.to &&
      prev.docVersion === this.docVersion
    ) {
      return
    }
    this.cursorSnap = {
      path: this.active,
      line: line.number,
      col,
      selectionFrom: sel.from,
      selectionTo: sel.to,
      docVersion: this.docVersion
    }
    for (const cb of this.cursorListeners) cb()
  }

  get activePath(): string | null {
    return this.active
  }

  has(path: string): boolean {
    return this.docs.has(path)
  }

  paths(): string[] {
    return [...this.docs.keys()]
  }

  private extensionsFor(path: string): Extension[] {
    const syntax: EditorSyntax = LATEX_EXT.test(path) ? 'latex' : BIB_EXT.test(path) ? 'bibtex' : 'plain'
    return syntax === 'latex' ? this.latexExt : syntax === 'bibtex' ? this.bibExt : this.plainExt
  }

  open(path: string, content: string): void {
    if (!this.docs.has(path)) {
      const extensions = this.extensionsFor(path)
      let state = EditorState.create({ doc: content, extensions })
      const savedDoc = state.doc
      state = state.update({
        effects: [lspCompartment.reconfigure(this.lspFor(path)), visualCompartment.reconfigure(LATEX_EXT.test(path) ? this.visual : [])]
      }).state
      // The preamble shows folded at the top, so start in the text below it.
      const cursor = initialCursor(state)
      if (cursor !== null) state = state.update({ selection: { anchor: cursor } }).state
      this.docs.set(path, { state, savedDoc, scrollTop: 0 })
      this.refreshDiagnostics(path)
    }
    this.activate(path)
  }

  activate(path: string): void {
    if (this.active === path) return
    this.stash()
    const doc = this.docs.get(path)
    if (!doc) return
    this.active = path
    this.view.setState(doc.state)
    this.emitCursor(doc.state)
    requestAnimationFrame(() => {
      this.view.scrollDOM.scrollTop = doc.scrollTop
      this.view.focus()
    })
  }

  /** Detaches the view from any document (e.g. when an image is shown instead). */
  deactivate(): void {
    this.stash()
    this.active = null
    this.cursorSnap = { path: null, line: 1, col: 1, selectionFrom: 0, selectionTo: 0, docVersion: this.docVersion }
    for (const cb of this.cursorListeners) cb()
  }

  close(path: string): void {
    if (this.active === path) {
      // Swap in an empty state so the closed file's language-server plugin shuts down.
      this.view.setState(EditorState.create({ doc: '' }))
      this.active = null
      this.cursorSnap = { path: null, line: 1, col: 1, selectionFrom: 0, selectionTo: 0, docVersion: this.docVersion }
      for (const cb of this.cursorListeners) cb()
    }
    this.docs.delete(path)
  }

  rename(from: string, to: string): void {
    const doc = this.docs.get(from)
    if (!doc) return
    this.stash()
    this.docs.delete(from)
    // The language server knows files by path, so reconnect under the new name.
    doc.state = doc.state.update({ effects: lspCompartment.reconfigure(this.lspFor(to)) }).state
    this.docs.set(to, doc)
    if (this.active === from) {
      this.active = to
      this.view.setState(doc.state)
      this.emitCursor(doc.state)
    }
  }

  docOf(path: string): Text | undefined {
    if (path === this.active) return this.view.state.doc
    return this.docs.get(path)?.state.doc
  }

  content(path: string): string | undefined {
    return this.docOf(path)?.toString()
  }

  /** The text of a file as last loaded or saved. */
  savedContent(path: string): string | undefined {
    return this.docs.get(path)?.savedDoc.toString()
  }

  isDirty(path: string): boolean {
    const doc = this.docs.get(path)
    if (!doc) return false
    const current = path === this.active ? this.view.state.doc : doc.state.doc
    return !current.eq(doc.savedDoc)
  }

  dirtyPaths(): string[] {
    return [...this.docs.keys()].filter((p) => this.isDirty(p))
  }

  /** Returns a map of currently unsaved open buffers so search sees edits without touching disk. */
  dirtyContents(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const p of this.docs.keys()) {
      if (this.isDirty(p)) {
        const text = this.content(p)
        if (text !== undefined) out[p] = text
      }
    }
    return out
  }

  markSaved(path: string, savedText: Text | string): void {
    const doc = this.docs.get(path)
    if (!doc) return
    doc.savedDoc = typeof savedText === 'string' ? Text.of(savedText.split(/\r\n|\r|\n/)) : savedText
  }

  /**
   * Replaces a document with new content from disk unless it has unsaved edits.
   * Returns 'reloaded' if updated, 'unchanged' if already identical, or 'conflict' if dirty & different.
   */
  reloadFromDisk(path: string, content: string): 'reloaded' | 'unchanged' | 'conflict' {
    const doc = this.docs.get(path)
    if (!doc) return 'unchanged'
    const currentDoc = this.docOf(path)
    const nextDoc = Text.of(content.split(/\r\n|\r|\n/))
    if (currentDoc && currentDoc.eq(nextDoc)) {
      doc.savedDoc = currentDoc
      return 'unchanged'
    }
    // The disk still holds what was last saved, so only the buffer is ahead.
    if (nextDoc.eq(doc.savedDoc)) return 'unchanged'
    if (this.isDirty(path)) return 'conflict'
    this.forceReloadFromDisk(path, content)
    return 'reloaded'
  }

  /** Discards any unsaved local edits and replaces the buffer with `content`. */
  forceReloadFromDisk(path: string, content: string): void {
    const doc = this.docs.get(path)
    if (!doc) return
    const nextDoc = Text.of(content.split(/\r\n|\r|\n/))
    // Update savedDoc BEFORE dispatching so the synchronous updateListener sees dirty === false.
    doc.savedDoc = nextDoc
    this.update(path, (state) => {
      const head = Math.min(state.selection.main.head, nextDoc.length)
      return { changes: { from: 0, to: state.doc.length, insert: nextDoc }, selection: { anchor: head } }
    })
    this.callbacks.onChange(path, false)
  }

  /** Connects documents to the language server (or disconnects them when given null). */
  setLanguageServer(extensionFor: ((path: string) => Extension) | null): void {
    this.lspFor = extensionFor ?? (() => [])
    for (const path of this.docs.keys()) {
      this.update(path, () => ({ effects: lspCompartment.reconfigure(this.lspFor(path)) }))
    }
  }

  /** Turns the visual editor on or off for every open LaTeX document. */
  setVisual(
    enabled: boolean,
    images: ImageSource,
    getProjectMacros?: () => Record<string, string>,
    onOpenInclude?: (target: string) => void
  ): void {
    this.visualEnabled = enabled
    this.visual = enabled ? visualEditor(images, getProjectMacros, onOpenInclude) : []
    for (const path of this.docs.keys()) {
      if (!LATEX_EXT.test(path)) continue
      this.update(path, () => ({ effects: visualCompartment.reconfigure(this.visual) }))
      const state = path === this.active ? this.view.state : this.docs.get(path)!.state
      const cursor = initialCursor(state)
      if (cursor !== null) this.update(path, () => ({ selection: { anchor: cursor } }))
    }
    if (this.active) requestAnimationFrame(() => this.view.requestMeasure())
  }

  /** Notifies all open LaTeX visual editors to re-render with updated project preamble macros. */
  refreshVisualMacros(): void {
    if (!this.visualEnabled) return
    for (const path of this.docs.keys()) {
      if (!LATEX_EXT.test(path)) continue
      this.update(path, () => ({ effects: refreshVisualMacros.of(null) }))
    }
  }

  /** Shows compile errors and warnings as underlines and gutter markers in every open file. */
  applyCompileDiagnostics(entries: LogEntry[]): void {
    this.compileEntries = entries
    for (const path of this.docs.keys()) this.refreshDiagnostics(path)
  }

  applyLspDiagnostics(path: string, diagnostics: LspDiagnostic[]): void {
    this.lspDiagnostics.set(path, diagnostics)
    if (this.docs.has(path)) this.refreshDiagnostics(path)
  }

  refreshSpelling(): void {
    this.view.dispatch({ effects: refreshSpelling.of(null) })
  }

  /** Current cursor position as 1-based line and column, for SyncTeX. */
  cursor(): { line: number; column: number } | null {
    if (!this.active) return null
    const head = this.view.state.selection.main.head
    const line = this.view.state.doc.lineAt(head)
    return { line: line.number, column: head - line.from + 1 }
  }

  /** Returns the selected text if non-empty, else null. */
  selectedText(): string | null {
    if (!this.active) return null
    const sel = this.view.state.selection.main
    if (sel.empty) return null
    return this.view.state.sliceDoc(sel.from, sel.to)
  }

  goToLine(line: number, column?: number, length = 0): void {
    // Runs after activate() has restored the tab's scroll position in its own frame.
    requestAnimationFrame(() => {
      const doc = this.view.state.doc
      const l = doc.line(Math.max(1, Math.min(line, doc.lines)))
      const anchor = column !== undefined ? Math.min(l.from + Math.max(0, column), l.to) : l.from
      this.view.dispatch({
        selection: { anchor, head: Math.min(anchor + length, l.to) },
        effects: [EditorView.scrollIntoView(anchor, { y: 'center' }), flashEffect.of(l.from)]
      })
      this.view.focus()
      window.clearTimeout(this.flashTimer)
      this.flashTimer = window.setTimeout(() => this.view.dispatch({ effects: flashEffect.of(null) }), 1200)
    })
  }

  destroy(): void {
    window.clearTimeout(this.flashTimer)
    this.cursorListeners.clear()
    this.docs.clear()
    this.view.destroy()
  }

  private refreshDiagnostics(path: string): void {
    const doc = this.docs.get(path)
    if (!doc) return
    const state = path === this.active ? this.view.state : doc.state
    // Both layers are line-based, so recomputing them against the current document is cheap and stays aligned.
    const compile = compileToDiagnostics(state, this.compileEntries.filter((e) => e.file === path))
    const lsp = lspToDiagnostics(state, this.lspDiagnostics.get(path) ?? [])
    const all = [...compile, ...lsp]
    this.update(path, (s) => setDiagnostics(s, all))
  }

  private update(path: string, spec: (state: EditorState) => TransactionSpec): void {
    if (path === this.active) {
      this.view.dispatch(spec(this.view.state))
    } else {
      const doc = this.docs.get(path)
      if (doc) doc.state = doc.state.update(spec(doc.state)).state
    }
  }

  private stash(): void {
    if (!this.active) return
    const doc = this.docs.get(this.active)
    if (doc) {
      doc.state = this.view.state
      doc.scrollTop = this.view.scrollDOM.scrollTop
    }
  }
}

function compileToDiagnostics(state: EditorState, entries: LogEntry[]): Diagnostic[] {
  const out: Diagnostic[] = []
  for (const e of entries) {
    if (!e.line || e.line > state.doc.lines) continue
    const line = state.doc.line(e.line)
    // Underline the first non-blank stretch of the line instead of the leading indentation.
    const offset = line.text.length - line.text.trimStart().length
    out.push({
      from: line.from + offset,
      to: Math.max(line.to, line.from + offset),
      severity: e.level === 'error' ? 'error' : e.level === 'warning' ? 'warning' : 'info',
      message: e.message,
      source: e.level === 'typesetting' ? 'Typesetting' : 'LaTeX'
    })
  }
  return out
}

function lspToDiagnostics(state: EditorState, diagnostics: LspDiagnostic[]): Diagnostic[] {
  const doc = state.doc
  const pos = (p: { line: number; character: number }) => {
    if (p.line + 1 > doc.lines) return doc.length
    const line = doc.line(p.line + 1)
    return Math.min(line.from + p.character, line.to)
  }
  return diagnostics.map((d) => {
    const from = pos(d.range.start)
    const to = Math.max(from, pos(d.range.end))
    // chktex hints are stylistic, so keep them low-key.
    const severity: Diagnostic['severity'] = d.source === 'ChkTeX' || d.source === 'chktex' ? 'info' : d.severity === 1 ? 'error' : d.severity === 2 ? 'warning' : 'info'
    return { from, to, severity, message: d.message, source: d.source ?? 'texlab' }
  })
}
