import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, type CompletionSource } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab, toggleComment } from '@codemirror/commands'
import { bracketMatching, foldGutter, foldKeymap, foldService, HighlightStyle, indentOnInput, StreamLanguage, syntaxHighlighting } from '@codemirror/language'
import { stex } from '@codemirror/legacy-modes/mode/stex'
import { lintGutter } from '@codemirror/lint'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { EditorSelection, type EditorState, type Extension } from '@codemirror/state'
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
  type Command
} from '@codemirror/view'
import { tags as t } from '@lezer/highlight'
import { findLatexFoldEndLine, stripComment } from '@shared/texScan'
import { continueList, toggleCommand } from './commands'
import { spellChecker, type LanguageGetter } from './spell'

export const latexLanguage = StreamLanguage.define(stex)

/** Lightweight BibTeX syntax highlighter for `.bib` files. */
export const bibtexLanguage = StreamLanguage.define<{ inString: boolean; braceDepth: number }>({
  startState: () => ({ inString: false, braceDepth: 0 }),
  token(stream, state) {
    if (stream.eatSpace()) return null
    if (stream.peek() === '%' && !state.inString) {
      stream.skipToEnd()
      return 'comment'
    }
    if (state.inString) {
      while (!stream.eol()) {
        const ch = stream.next()
        if (ch === '\\') {
          stream.next()
          continue
        }
        if (ch === '"') {
          state.inString = false
          break
        }
      }
      return 'string'
    }
    if (stream.match(/^@[a-zA-Z]+/)) return 'keyword'
    if (stream.match(/^"([^"\\]|\\.)*"/)) return 'string'
    if (stream.peek() === '"') {
      stream.next()
      state.inString = true
      return 'string'
    }
    if (stream.match(/^[a-zA-Z_][a-zA-Z0-9_-]*(?=\s*=)/)) return 'atom'
    if (stream.match(/^[0-9]+/)) return 'number'
    if (stream.match(/^[{}(),=#]/)) {
      const ch = stream.current()
      if (ch === '{') state.braceDepth++
      else if (ch === '}' && state.braceDepth > 0) state.braceDepth--
      return 'bracket'
    }
    if (stream.match(/^\\[a-zA-Z@]+/)) return 'tagName'
    // Citation key right after `@type{`
    if (state.braceDepth === 1 && stream.match(/^[^,\s{}"]+?(?=\s*,)/)) return 'tagName'
    stream.next()
    return null
  }
})

// Colours come from CSS variables so light and dark themes share one definition.
const latexHighlight = HighlightStyle.define([
  { tag: t.tagName, color: 'var(--hl-command)' },
  { tag: t.keyword, color: 'var(--hl-keyword)' },
  { tag: t.atom, color: 'var(--hl-argument)' },
  { tag: t.string, color: 'var(--hl-argument)' },
  { tag: t.special(t.variableName), color: 'var(--hl-math)' },
  { tag: t.number, color: 'var(--hl-math)' },
  { tag: t.bracket, color: 'var(--hl-bracket)' },
  { tag: t.comment, color: 'var(--hl-comment)', fontStyle: 'italic' },
  { tag: t.invalid, color: 'var(--error)' }
])

/** Code folding for LaTeX sections and `\begin{env}...\end{env}` blocks. */
function latexFold(state: EditorState, lineStart: number, lineEnd: number): { from: number; to: number } | null {
  const doc = state.doc
  const line = doc.lineAt(lineStart)
  const endIdx = findLatexFoldEndLine(doc.lines, (idx) => doc.line(idx + 1).text, line.number - 1)
  if (endIdx === null) return null
  const to = doc.line(endIdx + 1).to
  return to > lineEnd ? { from: lineEnd, to } : null
}

/** Auto-closes an unclosed `\begin{env}` on Enter, placing the cursor indented inside. */
const autoCloseEnvironment: Command = (view) => {
  const { state } = view
  const sel = state.selection.main
  if (!sel.empty) return false
  const line = state.doc.lineAt(sel.head)
  const before = line.text.slice(0, sel.head - line.from)
  const after = line.text.slice(sel.head - line.from)
  if (after.trim() !== '') return false
  const m = /^(\s*)\\begin\{([A-Za-z*]+)\}(?:\[[^\]]*\])*(?:\{[^}]*\})*\s*$/.exec(before)
  if (!m) return false
  const indent = m[1]
  const env = m[2]
  if (env === 'document') return false

  // Count net unclosed occurrences of this environment across the document.
  const escaped = env.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`\\\\(begin|end)\\{${escaped}\\}`, 'g')
  let balance = 0
  for (let ln = 1; ln <= state.doc.lines; ln++) {
    const code = stripComment(state.doc.line(ln).text)
    re.lastIndex = 0
    let tok: RegExpExecArray | null
    while ((tok = re.exec(code))) balance += tok[1] === 'begin' ? 1 : -1
  }
  if (balance <= 0) return false

  const bodyPrefix = env === 'itemize' || env === 'enumerate' || env === 'description' ? `${indent}  \\item ` : `${indent}  `
  const insert = `\n${bodyPrefix}\n${indent}\\end{${env}}`
  view.dispatch({
    changes: { from: sel.head, to: sel.head, insert },
    selection: EditorSelection.cursor(sel.head + 1 + bodyPrefix.length),
    scrollIntoView: true
  })
  return true
}

const editorTheme = EditorView.theme({
  '&': { height: '100%', fontSize: 'var(--editor-font-size, 13.5px)', backgroundColor: 'var(--bg)', color: 'var(--text)' },
  '.cm-scroller': { fontFamily: "'SF Mono', Menlo, Monaco, monospace", lineHeight: '1.6' },
  '.cm-content': { padding: '8px 0', caretColor: 'var(--text)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--text)' },
  '.cm-gutters': { background: 'var(--bg-subtle)', borderRight: '1px solid var(--border)', color: 'var(--text-faint)' },
  '.cm-activeLineGutter': { background: 'var(--bg-sunken)' },
  '.cm-activeLine': { background: 'var(--active-line)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { background: 'var(--select-strong) !important' },
  '.cm-selectionMatch': { background: 'var(--selection-match)' },
  '.cm-matchingBracket': { background: 'var(--selection-match)', outline: '1px solid var(--border-strong)' },
  '.cm-searchMatch': { background: 'var(--search-match)', outline: '1px solid var(--warning)' },
  '.cm-searchMatch.cm-searchMatch-selected': { background: 'var(--search-match-strong)' },
  '.cm-panels': { background: 'var(--bg-subtle)', color: 'var(--text)' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--border)' },
  '.cm-tooltip': { background: 'var(--bg)', border: '1px solid var(--border)', color: 'var(--text)', borderRadius: '6px' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { background: 'var(--select-strong)', color: 'var(--text)' },
  '.cm-completionDetail': { color: 'var(--text-muted)', fontStyle: 'normal', marginLeft: '1em' },
  '.cm-foldPlaceholder': { background: 'var(--bg-sunken)', border: '1px solid var(--border)', color: 'var(--text-muted)' },
  '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: 'underline wavy var(--error)', textUnderlineOffset: '3px' },
  '.cm-lintRange-warning': { backgroundImage: 'none', textDecoration: 'underline wavy var(--warning)', textUnderlineOffset: '3px' },
  '.cm-lintRange-info': { backgroundImage: 'none', textDecoration: 'underline dotted var(--info)', textUnderlineOffset: '3px' },
  '.cm-misspelled': { textDecoration: 'underline wavy var(--spelling)', textDecorationSkipInk: 'none', textUnderlineOffset: '3px' },
  '.cm-flash-line': { background: 'var(--flash) !important', transition: 'background 1s' }
})

export interface EditorHooks {
  onSave: () => void
  onCompile: () => void
  onSyncToPdf: () => void
  /** Completion sources, read on every request so they can change at runtime (texlab on/off). */
  completionSources: () => CompletionSource[]
  spellEnabled: () => boolean
  spellLanguage: LanguageGetter
}

export type EditorSyntax = 'latex' | 'bibtex' | 'plain'

export function baseExtensions(hooks: EditorHooks, syntax: EditorSyntax): Extension[] {
  const isLatex = syntax === 'latex'
  // Expose each source as its own slot so CodeMirror merges different `from` offsets
  // and preserves each source's `validFor` (avoiding redundant texlab IPC calls).
  const dynamicSlot = (index: number): CompletionSource => (ctx) => {
    const src = hooks.completionSources()[index]
    return src ? src(ctx) : null
  }

  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    foldGutter(),
    lintGutter(),
    drawSelection(),
    dropCursor(),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    autocompletion({
      override: [dynamicSlot(0), dynamicSlot(1)],
      icons: false,
      activateOnTypingDelay: 50
    }),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    EditorView.lineWrapping,
    ...(isLatex ? [latexLanguage, foldService.of(latexFold), spellChecker(hooks.spellEnabled, hooks.spellLanguage)] : []),
    ...(syntax === 'bibtex' ? [bibtexLanguage] : []),
    syntaxHighlighting(latexHighlight),
    editorTheme,
    keymap.of([
      { key: 'Mod-s', run: () => (hooks.onSave(), true) },
      { key: 'Mod-Enter', run: () => (hooks.onCompile(), true) },
      { key: 'Mod-j', run: () => (hooks.onSyncToPdf(), true) },
      { key: 'Mod-b', run: (v) => (toggleCommand(v, 'textbf'), true) },
      { key: 'Mod-i', run: (v) => (toggleCommand(v, 'textit'), true) },
      { key: 'Mod-/', run: toggleComment },
      ...(isLatex ? [{ key: 'Enter', run: autoCloseEnvironment }, { key: 'Enter', run: continueList }] : []),
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...foldKeymap,
      ...completionKeymap,
      indentWithTab
    ])
  ]
}
