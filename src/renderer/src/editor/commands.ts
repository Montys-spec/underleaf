import { startCompletion } from '@codemirror/autocomplete'
import { type ChangeSpec, EditorSelection, type EditorState, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { proseWordTokens } from '@shared/spellScan'
import { groupEnd, parseVisual, type VisualDoc, type VNode } from '@shared/visualParse'
import { bodyStart, envPairs, liftItem, planEnter, wrapperOf } from './visual/edits'

/**
 * Formatting actions for the editor toolbar. They edit LaTeX source, so they work the
 * same in the code and visual editors. Each is one undo step and leaves source that compiles.
 */

interface Span {
  from: number
  to: number
}

type ListNode = Extract<VNode, { kind: 'begin' | 'end' }>

const parseState = (state: EditorState): VisualDoc => parseVisual(state.doc.toString())

/** Commands dispatch as "input.format", so undo never merges them with the typing around them. */
function run(view: EditorView, spec: TransactionSpec | null): void {
  if (spec) view.dispatch({ scrollIntoView: true, userEvent: 'input.format', ...spec })
  view.focus()
}

// ---- Bold and italic ----------------------------------------------------------------------

/** Looks a format command stands for, so that ⌘I also undoes \emph. */
const SAME_STYLE: Record<string, string[]> = { textbf: ['bold'], textit: ['italic', 'emph'] }

/** Nodes \textbf{...} may not contain; formatting goes around them instead. */
const BARRIERS = new Set<VNode['kind']>(['item', 'begin', 'end', 'comment', 'table', 'include', 'maketitle', 'rule', 'drawing', 'contents', 'declare'])
/** Commands of the document's own may hold whole paragraphs, so they count too. */
const isBarrier = (n: VNode) => BARRIERS.has(n.kind) || (n.kind === 'macro' && n.args.length > 0)

/** What separates the cells of a table, and the ends of the table itself. Other escapes match so that \& is not taken for &. */
const TABLE_MARKUP = /\\(?:begin|end)\s*\{[^}]*\}(?:\s*\[[^\]]*\]|\s*\{(?:[^{}]|\{[^{}]*\})*\})*|\\\\(?:\s*\[[^\]]*\])?|\\(?:hline|cline|toprule|midrule|bottomrule|cmidrule)\b(?:\([^)]*\))?(?:\{[^}]*\})?|\\[\s\S]|&/g

const PAR = /\\par(?![A-Za-z@])/

/** `{...}` groups between two positions, with the command they belong to. */
function braceGroups(text: string, from: number, to: number): { open: number; close: number; start: number }[] {
  const out: { open: number; close: number; start: number }[] = []
  const stack: { open: number; start: number }[] = []
  let command = -1
  for (let i = from; i < to; i++) {
    const c = text[i]
    if (c === '\\') {
      const name = /^\\(?:[A-Za-z@]+\*?|[\s\S])/.exec(text.slice(i, i + 60))![0]
      command = name.length > 2 ? i : -1
      i += name.length - 1
    } else if (c === '%') {
      const nl = text.indexOf('\n', i)
      i = nl === -1 ? to : nl
    } else if (c === '{') {
      stack.push({ open: i, start: command === -1 ? i : command })
      command = -1
    } else if (c === '}') {
      const g = stack.pop()
      if (g) out.push({ ...g, close: i })
      // \cmd{a}{b}: the second argument belongs to the same command.
      command = g && g.start !== g.open ? g.start : -1
    } else if (c === '[' && command !== -1) {
      const e = groupEnd(text, i, '[', ']')
      if (e === -1 || e > to) command = -1
      else i = e - 1
    } else if (command !== -1) command = -1
  }
  return out
}

const intersects = (a: Span, b: Span) => a.from < b.to && a.to > b.from
const contains = (a: Span, b: Span) => a.from <= b.from && a.to >= b.to

/** Turns a format on or off for one range. Returns the changes and what to select afterwards. */
function planFormat(state: EditorState, parse: VisualDoc, cmd: string, range: Span): { changes: ChangeSpec[]; select: (map: (pos: number, assoc: number) => number) => Span } | null {
  const text = state.doc.toString()
  const slice = (a: number, b: number) => text.slice(a, b)
  const same = parse.nodes.filter((n): n is Extract<VNode, { kind: 'format' }> => n.kind === 'format' && (SAME_STYLE[cmd] ?? []).includes(n.style))
  const unwrap = (n: { from: number; to: number; contentFrom: number; contentTo: number }): ChangeSpec[] => [
    { from: n.from, to: n.contentFrom },
    { from: n.contentTo, to: n.to }
  ]

  if (range.from === range.to) {
    const c = range.from
    const own = same.findLast((n) => n.from <= c && c < n.to)
    const keep = { changes: [] as ChangeSpec[], select: () => ({ from: c, to: c }) }
    // At the end of bold text, the command stops the bold rather than undoing it.
    if (own && c === own.contentTo && own.contentTo > own.contentFrom) return { ...keep, select: () => ({ from: own.to, to: own.to }) }
    if (own) return { changes: unwrap(own), select: (map) => ({ from: map(c, 1), to: map(c, 1) }) }
    if (outsideMarkup(state, parse, c) !== c || parse.nodes.some((n) => (n.kind === 'math' || n.kind === 'comment') && n.from < c && n.to > c)) return null
    // Text before the first \item of a list is an error.
    const mark = parse.nodes.findLast((n) => n.from < c && (n.kind === 'begin' || n.kind === 'end' || n.kind === 'item'))
    if (mark?.kind === 'begin' && mark.list) return null
    const line = state.doc.lineAt(c)
    const word = proseWordTokens(line.text).find((t) => line.from + t.from < c && c < line.from + t.to)
    if (word) {
      const from = line.from + word.from
      return { changes: [{ from, insert: `\\${cmd}{` }, { from: line.from + word.to, insert: '}' }], select: (map) => ({ from: map(c, 1), to: map(c, 1) }) }
    }
    return { changes: [{ from: c, insert: `\\${cmd}{}` }], select: () => ({ from: c + cmd.length + 2, to: c + cmd.length + 2 }) }
  }

  // Take in commands, symbols and unknown groups that the selection cuts in half.
  let { from, to } = range
  if (parse.preamble && from < parse.preamble.to && to > slice(0, parse.preamble.to).lastIndexOf('\\begin')) from = Math.min(parse.preamble.to, to)
  const trim = (s: Span): Span => {
    let { from: a, to: b } = s
    for (let again = true; again; ) {
      again = false
      while (a < b && /\s/.test(text[a])) a++
      while (b > a && /\s/.test(text[b - 1])) b--
      for (const n of parse.nodes) {
        if (n.kind !== 'layout' || n.from < a || n.to > b) continue
        if (n.from === a && n.to > a) (a = n.to), (again = true)
        else if (n.to === b && n.from < b && n.from >= a) (b = n.from), (again = true)
      }
    }
    return { from: a, to: b }
  }
  ;({ from, to } = trim({ from, to }))
  if (from >= to) return null
  const top = Math.max(0, text.lastIndexOf('\n\n', from))
  const bottom = text.indexOf('\n\n', to)
  const groups = braceGroups(text, top, bottom === -1 ? text.length : bottom)
  // Command names and escapes, which a selection may end in the middle of.
  const names = [...slice(top, bottom === -1 ? text.length : bottom).matchAll(/\\(?:[A-Za-z@]+\*?|[\s\S])/g)].map((m) => ({ from: top + m.index, to: top + m.index + m[0].length }))
  const wrappers = parse.nodes.filter((n) => n.kind !== 'math' && n.to > top).flatMap((n) => wrapperOf(n, slice) ?? [])
  const known = new Set(wrappers.map((w) => w.contentFrom - 1))
  for (let again = true; again; ) {
    again = false
    const grow = (s: Span) => {
      if (s.from >= from && s.to <= to) return
      from = Math.min(from, s.from)
      to = Math.max(to, s.to)
      again = true
    }
    for (const n of parse.nodes) {
      if (n.from >= to) break
      if (n.to <= from) continue
      const w = n.kind === 'math' ? null : wrapperOf(n, slice)
      if (w) {
        // Ending inside the command's own markup counts as the whole command.
        if ((from > w.from && from < w.contentFrom) || (to > w.from && to < w.contentFrom) || (to > w.contentTo && to < w.to) || (from > w.contentTo && from < w.to)) grow(w)
      } else if (n.kind !== 'table' && n.kind !== 'float' && n.kind !== 'begin' && n.kind !== 'end' && n.kind !== 'comment') grow(n)
    }
    for (const m of names) if ((from > m.from && from < m.to) || (to > m.from && to < m.to)) grow(m)
    for (const g of groups) {
      if (known.has(g.open)) continue
      if ((to > g.start && to <= g.open) || (from > g.start && from <= g.open)) grow({ from: g.start, to: g.close + 1 })
      const opens = g.open >= from && g.open < to
      const closes = g.close >= from && g.close < to
      if (opens !== closes) grow({ from: g.start, to: g.close + 1 })
      else if (opens && g.start < from) grow({ from: g.start, to })
    }
    for (const n of same) if (intersects(n, { from, to }) && !contains(n, { from, to }) && !contains({ from, to }, n)) grow(n)
  }

  // Split at everything that cannot be inside the command: paragraphs, bullets, table cells...
  const area = { from, to }
  const barriers: Span[] = []
  for (const m of slice(from, to).matchAll(/\n[ \t]*\n\s*/g)) barriers.push({ from: from + m.index, to: from + m.index + m[0].length })
  for (const n of parse.nodes) {
    if (!intersects(n, area)) continue
    if (n.kind === 'table' && contains(n, area)) {
      for (const m of slice(n.from, n.to).matchAll(TABLE_MARKUP)) {
        const mark = { from: n.from + m.index, to: n.from + m.index + m[0].length }
        if ((/^(?:\\\\|&)/.test(m[0]) || m[0].length > 2) && intersects(mark, area)) barriers.push(mark)
      }
    } else if (isBarrier(n) || (n.kind === 'math' && n.display)) {
      if (contains(n, area)) return null
      barriers.push({ from: n.from, to: n.to })
    }
  }
  const inner = wrappers.filter((w) => intersects(w, area))
  const structural = new Set(parse.nodes.filter((n) => n.kind === 'section' || n.kind === 'caption' || n.kind === 'verb' || n.kind === 'letter').map((n) => n.from))
  for (let again = true; again; ) {
    again = false
    for (const w of [...inner]) {
      const open = { from: w.from, to: w.contentFrom }
      const close = { from: w.contentTo, to: w.to }
      if (contains(area, w) && !structural.has(w.from) && !barriers.some((b) => intersects(b, w))) continue
      barriers.push(open, close)
      inner.splice(inner.indexOf(w), 1)
      again = true
    }
  }
  barriers.sort((a, b) => a.from - b.from)
  const parts: Span[] = []
  let at = from
  for (const b of [...barriers, { from: to, to }]) {
    if (b.from > at) {
      const part = trim({ from: at, to: Math.min(b.from, to) })
      if (part.to > part.from) parts.push(part)
    }
    at = Math.max(at, b.to)
  }
  // \par ends a paragraph, which cannot happen inside \textbf{...}: go into a group such as {\centering ... \par}.
  for (let i = parts.length - 1; i >= 0; i--) {
    let p = parts[i]
    if (!PAR.test(slice(p.from, p.to))) continue
    const group = groups.find((g) => g.open === p.from && g.start === g.open && g.close + 1 === p.to)
    // Behind the group's own \centering and sizes, which must last until the \par.
    const styled = group && parse.nodes.find((n) => n.kind === 'styled' && n.from === group.open)
    if (group) p = trim({ from: styled && 'contentFrom' in styled ? styled.contentFrom : group.open + 1, to: group.close })
    if (group && p.from < p.to && !PAR.test(slice(p.from, p.to))) parts[i] = p
    else parts.splice(i, 1)
  }
  if (!parts.length) return null

  const home = (p: Span) => same.find((n) => n.contentFrom <= p.from && n.contentTo >= p.to)
  const covered = (p: Span) => {
    if (home(p)) return true
    let rest = p.from
    for (const n of same) if (n.from >= p.from && n.to <= p.to && slice(rest, n.from).trim() === '') rest = Math.max(rest, n.to)
    return slice(rest, p.to).trim() === '' && rest > p.from
  }

  const changes: ChangeSpec[] = []
  const first = parts[0]
  const last = parts[parts.length - 1]
  if (parts.every(covered)) {
    const done = new Set<VNode>()
    for (const p of parts) {
      const n = home(p)
      for (const s of n ? [n] : same.filter((x) => x.from >= p.from && x.to <= p.to)) {
        if (done.has(s)) continue
        done.add(s)
        const before = trim({ from: s.contentFrom, to: Math.max(s.contentFrom, p.from) })
        const after = trim({ from: Math.min(s.contentTo, p.to), to: s.contentTo })
        const nested = groups.some((g) => g.open >= s.contentFrom && g.close < s.contentTo && g.open < p.from && g.close >= p.to)
        const alone = parts.filter((q) => intersects(q, s)).length === 1 && !nested
        if (!alone || (before.from >= before.to && after.from >= after.to)) changes.push(...unwrap(s))
        else {
          // Only part of the bold text was selected: the rest stays bold.
          if (before.from < before.to) changes.push({ from: before.to, insert: '}' })
          else changes.push({ from: s.from, to: s.contentFrom })
          if (after.from < after.to) changes.push({ from: after.from, insert: slice(s.from, s.contentFrom) })
          else changes.push({ from: s.contentTo, to: s.to })
        }
      }
    }
  } else {
    for (const p of parts) {
      if (home(p)) continue
      changes.push({ from: p.from, insert: `\\${cmd}{` })
      for (const n of same) if (n.from >= p.from && n.to <= p.to) changes.push(...unwrap(n))
      changes.push({ from: p.to, insert: '}' })
    }
  }
  return { changes, select: (map) => ({ from: map(first.from, 1), to: map(last.to, -1) }) }
}

/** Wraps the selection (or the word at the cursor) in \cmd{...}, or removes the command again. */
export function formatSpec(state: EditorState, cmd: string): TransactionSpec | null {
  const parse = parseState(state)
  const plan = planFormat(state, parse, cmd, state.selection.main)
  if (!plan) return null
  const changes = state.changes(plan.changes)
  const { from, to } = plan.select((pos, assoc) => changes.mapPos(pos, assoc))
  return { changes, selection: EditorSelection.range(from, Math.max(from, to)) }
}

export function toggleCommand(view: EditorView, cmd: string): void {
  run(view, formatSpec(view.state, cmd))
}

// ---- Headings -----------------------------------------------------------------------------

export const HEADINGS = [
  { value: '', label: 'Normal text' },
  { value: 'chapter', label: 'Chapter' },
  { value: 'section', label: 'Section' },
  { value: 'subsection', label: 'Subsection' },
  { value: 'subsubsection', label: 'Subsubsection' },
  { value: 'paragraph', label: 'Paragraph' }
]

const documentClass = (state: EditorState): string | undefined => /^[^%\n]*\\documentclass\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/m.exec(state.sliceDoc(0, 20000))?.[1].trim()

/** The headings the document's class defines: letters have none, articles have no chapters. */
export function headingsFor(state: EditorState): typeof HEADINGS {
  const cls = documentClass(state)
  if (cls === 'letter' || cls === 'scrlttr2') return HEADINGS.slice(0, 1)
  if (cls && /^(?:ext)?article$|^scrartcl$|^beamer$/.test(cls)) return HEADINGS.filter((h) => h.value !== 'chapter')
  return HEADINGS
}

interface Heading {
  command: string
  star: string
  from: number
  to: number
  contentFrom: number
  contentTo: number
}

/** The heading that starts on a line, with its title's exact range. */
function headingOn(state: EditorState, lineNumber: number): Heading | null {
  const line = state.doc.line(lineNumber)
  const m = /^\s*\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)(\*?)\s*/.exec(line.text)
  if (!m) return null
  const from = line.from + /^\s*/.exec(line.text)![0].length
  // Titles may span a few lines.
  const text = state.sliceDoc(from, Math.min(state.doc.length, line.to + 2000))
  let i = m[0].length - (from - line.from)
  if (text[i] === '[') {
    i = groupEnd(text, i, '[', ']')
    if (i === -1) return null
    i += /^\s*/.exec(text.slice(i))![0].length
  }
  const end = groupEnd(text, i)
  return end === -1 ? null : { command: m[1], star: m[2], from, to: from + end, contentFrom: from + i + 1, contentTo: from + end - 1 }
}

/** The heading command on the cursor's line, or '' for normal text. */
export function currentHeading(view: EditorView): string {
  const { state } = view
  return headingOn(state, state.doc.lineAt(state.selection.main.head).number)?.command ?? ''
}

/** Turns the selected lines into headings of the given kind, or back into normal text. */
export function headingSpec(state: EditorState, cmd: string): TransactionSpec | null {
  const { main } = state.selection
  const { doc } = state
  const parse = parseState(state)
  const first = doc.lineAt(main.from).number
  const lastLine = doc.lineAt(main.to)
  const last = !main.empty && main.to === lastLine.from ? lastLine.number - 1 : lastLine.number
  const changes: { from: number; to?: number; insert?: string }[] = []
  let select: ((map: (pos: number, assoc: number) => number) => Span) | null = null

  for (let l = first; l <= last; l++) {
    const line = doc.line(l)
    const heading = headingOn(state, l)
    if (heading) {
      if (cmd) changes.push({ from: heading.from, to: heading.from + 1 + heading.command.length, insert: `\\${cmd}` })
      else changes.push({ from: heading.from, to: heading.contentFrom }, { from: heading.contentTo, to: heading.to })
      select = (map) => ({ from: map(heading.contentTo, -1), to: map(heading.contentTo, -1) })
      l = Math.max(l, doc.lineAt(heading.to).number)
      continue
    }
    if (!cmd) continue
    if (line.text.trim() === '') {
      if (first !== last) continue
      const at = line.to + cmd.length + 2
      return { changes: { from: line.to, insert: `\\${cmd}{Title}` }, selection: EditorSelection.range(at, at + 5) }
    }
    const nodes = parse.nodes.filter((n) => n.from <= line.to && n.to >= line.from)
    const item = nodes.find((n) => n.kind === 'item' && n.from >= line.from)
    if (item) {
      // Headings do not belong in lists, so the item leaves its list first.
      const lifted = first === last ? liftItem(state, parse, item, main.head, (body) => (/\n|%|^\s*$/.test(body) ? '' : `\\${cmd}{${body.trim()}}`)) : null
      const made = lifted && lifted !== 'nothing' ? (lifted.changes as { insert: string }).insert : ''
      if (!lifted || lifted === 'nothing' || !made.includes(`\\${cmd}{`) || made.includes('\\item \\')) return null
      return { changes: lifted.changes, selection: lifted.selection }
    }
    // Only ordinary lines of text can become headings.
    if (nodes.some((n) => n.kind === 'begin' || n.kind === 'end' || n.kind === 'section' || n.kind === 'letter' || n.kind === 'macro' || n.kind === 'contents' || n.kind === 'table' || n.kind === 'float' || n.kind === 'include' || n.kind === 'maketitle' || (n.kind === 'math' && n.display))) continue
    if (parse.preamble && line.from <= parse.preamble.to) continue
    const from = line.from + /^\s*/.exec(line.text)![0].length
    let to = nodes.find((n) => n.kind === 'comment')?.from ?? line.to
    to = from + state.sliceDoc(from, to).replace(/(?:\s|\\\\(?:\[[^\]]*\])?)*$/, '').length
    if (to <= from) continue
    const source = state.sliceDoc(from, to)
    if (groupEnd(`{${source}}`, 0) !== source.length + 2) continue
    if (PAR.test(source)) {
      // {\centering\large Title\par} keeps its look, but a heading cannot contain the \par.
      const end = /\\par\s*\}$/.exec(source)
      if (!end || source[0] !== '{' || groupEnd(source, 0) !== source.length || PAR.test(source.slice(0, end.index))) continue
      changes.push({ from, to: from + 1, insert: `\\${cmd}{` }, { from: from + end.index, to: from + source.length, insert: '}' })
      select = (map) => ({ from: map(from + end.index, -1), to: map(from + end.index, -1) })
      continue
    }
    changes.push({ from, insert: `\\${cmd}{` }, { from: to, to: to + /^(?:\s*\\\\(?:\[[^\]]*\])?)*/.exec(state.sliceDoc(to, line.to))![0].length, insert: '}' })
    select = (map) => ({ from: map(to, -1), to: map(to, -1) })
  }
  if (!changes.length || !select) return null
  const set = state.changes(changes)
  const { from, to } = select((pos, assoc) => set.mapPos(pos, assoc))
  return { changes: set, selection: EditorSelection.range(from, to) }
}

export function setHeading(view: EditorView, cmd: string): void {
  run(view, headingSpec(view.state, cmd))
}

// ---- Lists --------------------------------------------------------------------------------

/** Enter at the end of an item starts the next one, in the code editor too. */
export function continueList(view: EditorView): boolean {
  const { state } = view
  const line = state.doc.lineAt(state.selection.main.head)
  // Look before parsing: most line breaks are not in lists.
  if (state.readOnly || !/\\item\b/.test(state.sliceDoc(Math.max(0, line.from - 2000), line.to))) return false
  const plan = planEnter(state, parseState(state), true)
  if (plan === null || plan === 'nothing') return false
  view.dispatch(plan)
  return true
}

/** Turns the selected lines into list items, inserts an empty list, or changes the list they are in. */
export function listSpec(state: EditorState, kind: 'itemize' | 'enumerate'): TransactionSpec | null {
  const { doc } = state
  const parse = parseState(state)
  const main = state.selection.main
  const sel = parse.preamble && main.from <= parse.preamble.to ? { from: bodyPosition(state, parse, main.from), to: bodyPosition(state, parse, main.to) } : { from: main.from, to: main.to }
  const picked = state.sliceDoc(sel.from, sel.to)
  const trimmed = { from: sel.from + (picked.length - picked.trimStart().length), to: sel.to - (picked.length - picked.trimEnd().length) }

  // The innermost list around the selection, or the one it consists of.
  let list: [ListNode, ListNode] | null = null
  for (const [a, b] of envPairs(parse.nodes)) {
    if (a.kind !== 'begin' || b.kind !== 'end' || !a.list) continue
    const around = a.from <= sel.from && b.to >= sel.to
    const exact = trimmed.from <= a.from && trimmed.to >= b.to && state.sliceDoc(trimmed.from, a.from).trim() === '' && state.sliceDoc(b.to, trimmed.to).trim() === ''
    if ((around || exact) && (!list || a.from > list[0].from)) list = [a, b]
  }
  if (list) return list[0].name.replace(/\*$/, '') === kind ? unwrapList(state, parse, list) : renameList(state, list, kind)

  const first = doc.lineAt(sel.from)
  const last = doc.lineAt(sel.to)
  const structured = parse.nodes.some((n) => n.from <= last.to && n.to >= first.from && (n.kind === 'begin' || n.kind === 'end' || n.kind === 'item' || n.kind === 'section' || n.kind === 'table' || n.kind === 'float' || n.kind === 'comment' || n.kind === 'include' || n.kind === 'maketitle' || (n.kind === 'math' && n.display)))
  const source = doc.sliceString(first.from, last.to)
  const plain = !structured && groupEnd(`{${source}}`, 0) === source.length + 2
  const indent = /^\s*/.exec(first.text)![0]
  const open = `${indent}\\begin{${kind}}\n${indent}  \\item `
  if (!plain) {
    // Not something that can be made into items: add an empty list below it instead.
    const at = doc.lineAt(intoItem(parse, outsideBlocks(parse, outsideMarkup(state, parse, sel.to)))).to
    return { changes: { from: at, insert: `\n${open}\n${indent}\\end{${kind}}` }, selection: { anchor: at + 1 + open.length } }
  }
  // Paragraphs separated by blank lines become one item each; otherwise every line does.
  const chunks = /\n[ \t]*\n/.test(source.trim()) ? source.split(/\n[ \t]*\n/) : source.split('\n')
  const items = chunks.map((s) => s.trim().replace(/(?:\s*\\\\(?:\[[^\]]*\])?)+$/, '')).filter((s) => s !== '')
  const body = (items.length ? items : ['']).join(`\n${indent}  \\item `)
  const insert = `${open}${body}\n${indent}\\end{${kind}}`
  return { changes: { from: first.from, to: last.to, insert }, selection: { anchor: first.from + open.length + body.length } }
}

/** Changes the kind of a list, dropping a custom label that would hide the new bullets or numbers. */
function renameList(state: EditorState, [begin, end]: [ListNode, ListNode], kind: string): TransactionSpec {
  const text = state.sliceDoc(begin.from, end.to)
  const changes: ChangeSpec[] = []
  const nameAt = (from: number, name: string) => {
    const at = from + state.sliceDoc(from, end.to).indexOf(name)
    changes.push({ from: at, to: at + name.length, insert: kind })
    return at + name.length + 1
  }
  const options = nameAt(begin.from, begin.name)
  nameAt(end.from, end.name)
  const close = text[options - begin.from] === '[' ? groupEnd(text, options - begin.from, '[', ']') : -1
  if (close !== -1 && /\blabel\s*=/.test(text.slice(options - begin.from, close))) changes.push({ from: options, to: begin.from + close })
  return { changes }
}

/** Turns a list back into paragraphs, or its items into items of the list around it. */
function unwrapList(state: EditorState, parse: VisualDoc, [begin, end]: [ListNode, ListNode]): TransactionSpec | null {
  const { doc } = state
  const pairs = [...envPairs(parse.nodes)].filter(([a]) => a.kind === 'begin' && (a as ListNode).list)
  const nested = pairs.some(([a, b]) => a.from < begin.from && b.to > end.to)
  const inner = pairs.filter(([a, b]) => a.from > begin.from && b.to < end.to)
  const items = parse.nodes.filter((n): n is Extract<VNode, { kind: 'item' }> => n.kind === 'item' && n.from > begin.from && n.to <= end.from && !inner.some(([a, b]) => a.from < n.from && b.to > n.to))
  const line = (n: Span) => ({ from: doc.lineAt(n.from), to: doc.lineAt(n.to) })
  const alone = (n: Span) => state.sliceDoc(line(n).from.from, n.from).trim() === '' && state.sliceDoc(n.to, line(n).to.to).trim().replace(/^\[[^\]]*\]$/, '') === ''
  if (!alone(begin) || !alone(end)) return null
  const changes: ChangeSpec[] = []
  const lastLine = line(end)
  changes.push({ from: line(begin).from.from, to: line(begin).to.to + 1 })
  if (!nested) {
    items.forEach((n, i) => {
      const start = doc.lineAt(n.from)
      const own = state.sliceDoc(start.from, n.from).trim() === ''
      // A blank line keeps the items apart as paragraphs of their own.
      const gap = i > 0 && start.number > 1 && doc.line(start.number - 1).text.trim() !== '' ? '\n' : ''
      const label = n.label ? `${n.label} ` : ''
      changes.push({ from: own ? start.from : n.from, to: n.to, insert: gap + label })
    })
  }
  const endFrom = lastLine.from.from > 0 ? lastLine.from.from - 1 : 0
  changes.push({ from: endFrom, to: lastLine.to.to })
  return { changes: mergeChanges(changes as { from: number; to: number; insert?: string }[]) }
}

/** Joins changes that touch, such as an empty list whose begin and end lines are neighbours. */
function mergeChanges(changes: { from: number; to: number; insert?: string }[]): ChangeSpec[] {
  const out: { from: number; to: number; insert?: string }[] = []
  for (const c of [...changes].sort((a, b) => a.from - b.from)) {
    const last = out[out.length - 1]
    if (last && c.from < last.to) {
      last.to = Math.max(last.to, c.to)
      last.insert = (last.insert ?? '') + (c.insert ?? '')
    } else out.push({ ...c })
  }
  return out
}

export function insertList(view: EditorView, kind: 'itemize' | 'enumerate'): void {
  run(view, listSpec(view.state, kind))
}

// ---- Insertions ---------------------------------------------------------------------------

/** A position in the body of the document: nothing can be inserted before \begin{document}. */
function bodyPosition(state: EditorState, parse: VisualDoc, pos: number): number {
  return !parse.preamble || pos > parse.preamble.to ? pos : bodyStart(state, parse)
}

/** Moves a position out of a command's own source, such as \end{ite|mize}, where nothing can go. */
function outsideMarkup(state: EditorState, parse: VisualDoc, pos: number): number {
  let out = parse.unknown.find((n) => n.from < pos && n.to > pos)?.to ?? pos
  for (const n of parse.nodes) {
    if (n.from >= out || n.to <= out || n.kind === 'float' || n.kind === 'comment') continue
    if (n.kind === 'math') {
      out = n.to
      continue
    }
    if (n.kind === 'table') {
      const source = state.sliceDoc(n.from, n.to)
      const head = /^\\begin\s*\{[^}]*\}(?:\s*\[[^\]]*\]|\s*\{(?:[^{}]|\{[^{}]*\})*\})*/.exec(source)?.[0].length ?? 0
      if (out < n.from + head || out > n.from + source.lastIndexOf('\\end')) out = n.to
      else for (const m of source.matchAll(/\\(?:[A-Za-z@]+\*?|[\s\S])/g)) if (n.from + m.index < out && n.from + m.index + m[0].length > out) out = n.from + m.index + m[0].length
      continue
    }
    const w = wrapperOf(n, (a, b) => state.sliceDoc(a, b))
    if (!w) out = n.to
    else if (out < w.contentFrom) out = w.contentFrom
    else if (out > w.contentTo) out = w.to
  }
  return out
}

/** Moves a position out of tables, figures, equations and commands around text, which cannot hold another block. */
function outsideBlocks(parse: VisualDoc, pos: number): number {
  let out = pos
  for (const n of parse.nodes) {
    if (n.from > out) break
    const closed = n.kind === 'float' || n.kind === 'table' || n.kind === 'math' || (n.kind !== 'styled' && 'contentFrom' in n)
    if (closed && n.from < out && n.to > out) out = n.to
  }
  return out
}

/** Moves a position between \begin{itemize} and the first \item into that item; anything before it is an error. */
function intoItem(parse: VisualDoc, pos: number): number {
  const mark = parse.nodes.findLast((n) => n.from < pos && (n.kind === 'begin' || n.kind === 'end' || n.kind === 'item'))
  if (mark?.kind !== 'begin' || !mark.list) return pos
  const next = parse.nodes.find((n) => n.from >= mark.to && (n.kind === 'begin' || n.kind === 'end' || n.kind === 'item'))
  return next?.kind === 'item' ? next.to : pos
}

const STANDARD_CLASS = /^(?:(?:ext)?(?:article|report|book|letter)|memoir|scr(?:artcl|reprt|book|lttr2))$/

/** Loads a package the inserted command needs, when the document has its own simple preamble. */
export function requirePackage(state: EditorState, parse: VisualDoc, name: string): ChangeSpec[] {
  if (!parse.preamble || !STANDARD_CLASS.test(documentClass(state) ?? '')) return []
  const pre = state.sliceDoc(0, parse.preamble.to).replace(/(^|[^\\])%[^\n]*/g, '$1')
  // Anything the preamble pulls in may load the package already.
  if (new RegExp(`\\{[^}]*\\b${name}\\b[^}]*\\}`).test(pre) || /\\(?:input|include|RequirePackage)\b/.test(pre)) return []
  const line = state.doc.lineAt(state.sliceDoc(0, parse.preamble.to).lastIndexOf('\\begin'))
  return [{ from: line.from, insert: `\\usepackage{${name}}\n` }]
}

/** Combines an insertion with a package line above it, and selects a part of the insertion. */
function insertion(state: EditorState, packages: ChangeSpec[], change: { from: number; to: number; insert: string }, at: number, length = 0): TransactionSpec {
  const before = state.changes(packages)
  const anchor = before.mapPos(change.from, 1) + at
  return { changes: [...packages, change], selection: EditorSelection.range(anchor, anchor + length) }
}

/** Selected text that may go inside $...$ or \href{}{...}: one paragraph, no structure. */
function inlineText(state: EditorState, parse: VisualDoc, range: Span, math: boolean): string | null {
  const text = state.sliceDoc(range.from, range.to)
  if (/\n[ \t]*\n/.test(text) || groupEnd(`{${text}}`, 0) !== text.length + 2) return null
  if (math && /(^|[^\\])[$%]/.test(text)) return null
  const clash = parse.nodes.some((n) => intersects(n, range) && (isBarrier(n) || n.kind === 'section' || n.kind === 'float' || n.kind === 'math' || (!math && n.kind === 'link') || !contains(range, n)) && !(wrapperOf(n, (a, b) => state.sliceDoc(a, b)) && 'contentFrom' in n && n.contentFrom <= range.from && n.contentTo >= range.to))
  return clash ? null : text
}

export function mathSpec(state: EditorState, display: boolean): TransactionSpec | null {
  const parse = parseState(state)
  const main = state.selection.main
  // Already in a formula: nothing to insert.
  if (parse.nodes.some((n) => n.kind === 'math' && n.from < main.from && n.to > main.to)) return null
  const text = inlineText(state, parse, main, true)
  const at = text === null ? main.to : main.from
  const range = bodyRange(state, parse, { from: at, to: main.to }, display)
  const tex = text ?? ''
  // An empty $$ would open a displayed formula, and a blank line inside \[ \] is an error.
  if (!display) return tex ? insertion(state, [], { ...range, insert: `$${tex}$` }, 1 + tex.length) : insertion(state, [], { ...range, insert: '\\(\\)' }, 2)
  const line = state.doc.lineAt(range.from)
  const prefix = state.sliceDoc(line.from, range.from).trim() === '' ? '' : '\n'
  const suffix = state.sliceDoc(range.to, state.doc.lineAt(range.to).to).trim() === '' ? '' : '\n'
  if (!tex.trim()) return insertion(state, [], { ...range, insert: `${prefix}\\[  \\]${suffix}` }, prefix.length + 3)
  return insertion(state, [], { ...range, insert: `${prefix}\\[\n  ${tex}\n\\]${suffix}` }, prefix.length + 5 + tex.length)
}

function bodyRange(state: EditorState, parse: VisualDoc, range: Span, block: boolean): Span {
  const empty = range.from === range.to
  const to = bodyPosition(state, parse, empty ? outsideMarkup(state, parse, range.to) : range.to)
  const from = empty ? to : Math.min(bodyPosition(state, parse, range.from), to)
  const out = intoItem(parse, block ? outsideBlocks(parse, to) : to)
  return out === to || !(empty || block) ? { from, to } : { from: out, to: out }
}

export function insertMath(view: EditorView, display: boolean): void {
  run(view, mathSpec(view.state, display))
}

export function linkSpec(state: EditorState): TransactionSpec | null {
  const parse = parseState(state)
  const main = state.selection.main
  const picked = inlineText(state, parse, main, false)
  const range = bodyRange(state, parse, { from: picked === null ? main.to : main.from, to: main.to }, false)
  return insertion(state, requirePackage(state, parse, 'hyperref'), { ...range, insert: `\\href{https://}{${picked?.trim() || 'link text'}}` }, '\\href{https://'.length)
}

export function insertLink(view: EditorView): void {
  run(view, linkSpec(view.state))
}

/** Inserts \ref{} or \cite{} and opens the completion list with labels or bibliography keys. */
export function insertReference(view: EditorView, cmd: 'ref' | 'cref' | 'cite'): void {
  const { state } = view
  const range = bodyRange(state, parseState(state), { from: state.selection.main.to, to: state.selection.main.to }, false)
  run(view, insertion(state, [], { ...range, insert: `\\${cmd}{}` }, cmd.length + 2))
  requestAnimationFrame(() => startCompletion(view))
}

/** Puts a block on lines of its own at the cursor, outside any other table, figure or formula. */
function blockSpec(state: EditorState, packages: string[], build: (parse: VisualDoc) => { source: string; select: string }): TransactionSpec {
  const parse = parseState(state)
  const { source, select } = build(parse)
  const at = bodyRange(state, parse, { from: state.selection.main.to, to: state.selection.main.to }, true).to
  const line = state.doc.lineAt(at)
  const prefix = state.sliceDoc(line.from, at).trim() === '' ? '' : '\n'
  const insert = `${prefix}${source}\n`
  return insertion(state, packages.flatMap((p) => requirePackage(state, parse, p)), { from: at, to: at, insert }, insert.indexOf(select), select.length)
}

/** Letters have no floats, so figures and tables stand in the text there. */
const hasFloats = (state: EditorState) => !/^(?:letter|scrlttr2)$/.test(documentClass(state) ?? '')

export function figureSpec(state: EditorState, path: string): TransactionSpec {
  const base = path.replace(/^.*\//, '').replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9]+/g, '-')
  const graphic = `\\includegraphics[width=0.8\\linewidth]{${path}}`
  return blockSpec(state, ['graphicx'], () =>
    hasFloats(state)
      ? { source: `\\begin{figure}[ht]\n  \\centering\n  ${graphic}\n  \\caption{Caption}\n  \\label{${uniqueLabel(state, `fig:${base}`)}}\n\\end{figure}`, select: 'Caption' }
      : { source: `\\begin{center}\n  ${graphic}\n\\end{center}`, select: '' }
  )
}

export function insertFigure(view: EditorView, path: string): void {
  run(view, figureSpec(view.state, path))
}

/** `label`, or `label-2`, `label-3`… if the document already defines it. */
function uniqueLabel(state: EditorState, label: string): string {
  const text = state.doc.toString()
  let candidate = label
  for (let n = 2; text.includes(`\\label{${candidate}}`); n++) candidate = `${label}-${n}`
  return candidate
}

export function tableSpec(state: EditorState, rows: number, cols: number): TransactionSpec {
  const header = Array.from({ length: cols }, (_, c) => `Heading ${c + 1}`).join(' & ')
  const body = Array.from({ length: Math.max(rows - 1, 1) }, () => Array.from({ length: cols }, () => '   ').join(' & ')).map((l) => `    ${l} \\\\`)
  const tabular = `  \\begin{tabular}{${'l'.repeat(cols)}}\n    \\hline\n    ${header} \\\\\n    \\hline\n${body.join('\n')}\n    \\hline\n  \\end{tabular}`
  return blockSpec(state, [], () => ({
    source: hasFloats(state)
      ? `\\begin{table}[ht]\n  \\centering\n${tabular}\n  \\caption{Caption}\n  \\label{${uniqueLabel(state, 'tab:table')}}\n\\end{table}`
      : `\\begin{center}\n${tabular}\n\\end{center}`,
    select: 'Heading 1'
  }))
}

export function insertTable(view: EditorView, rows: number, cols: number): void {
  run(view, tableSpec(view.state, rows, cols))
}
