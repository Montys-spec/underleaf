import { type ChangeSpec, EditorSelection, type EditorState, findClusterBreak, type Text, type TransactionSpec } from '@codemirror/state'
import type { VisualDoc, VNode } from '@shared/visualParse'

/**
 * Deleting in the visual editor. Backspace and friends work on the text the page shows:
 * markup around it is stepped over, never cut in half, and rendered blocks are selected
 * before they can be deleted. Everything here is a pure function of the editor state.
 */

const INDENT = /^[ \t]*/

export type DeleteUnit = 'char' | 'word' | 'line'

interface Span {
  from: number
  to: number
}

/** A node with markup on both sides of editable text, e.g. \textbf{...}. */
export interface Wrapper extends Span {
  contentFrom: number
  contentTo: number
}

/** The markup and text of a wrapper node, or null for nodes without editable text of their own. */
export function wrapperOf(node: VNode, text: (from: number, to: number) => string): Wrapper | null {
  if ('contentFrom' in node) return node
  if (node.kind === 'math' && !node.display && node.to - node.from >= 2) {
    const open = text(node.from, node.from + 1)
    const width = open === '$' ? 1 : text(node.from, node.from + 2) === '\\(' ? 2 : 0
    if (width) return { from: node.from, to: node.to, contentFrom: node.from + width, contentTo: node.to - width }
  }
  return null
}

const BLOCK_ATOMS = new Set<VNode['kind']>(['table', 'float', 'include', 'maketitle', 'rule', 'drawing', 'contents'])

/** Rendered as one object: the first Backspace next to it selects it, the second deletes it. */
function isAtom(node: VNode, source: string): boolean {
  if (BLOCK_ATOMS.has(node.kind) || (node.kind === 'math' && node.display)) return true
  if (node.kind === 'ref' || node.kind === 'cite' || node.kind === 'label' || node.kind === 'graphic' || node.kind === 'macro') return true
  return (node.kind === 'layout' || node.kind === 'declare') && /[}\]]$/.test(source) && source.length > 2
}

/** Shown as one character and typed as a short escape (\&, \"u, \\), so it is deleted as one. */
function isGlyph(node: VNode, source: string): boolean {
  if (node.kind === 'symbol') return /^(?:\\[^A-Za-z]|\{\\|\\[A-Za-z]+\s*\{)/.test(source) || source === '~'
  return node.kind === 'layout' && /^\\[^A-Za-z]/.test(source)
}

/** Where the folded preamble ends: with its line, unless text follows \begin{document} on it. */
export function foldEnd(doc: Text, preambleTo: number): number {
  const line = doc.lineAt(preambleTo)
  return /^\s*(?:%|$)/.test(doc.sliceString(preambleTo, line.to)) ? line.to : preambleTo
}

/** The first position of the body: the line after \begin{document}, or 0 without a preamble. */
export function bodyStart(state: EditorState, parse: VisualDoc): number {
  if (!parse.preamble) return 0
  const end = foldEnd(state.doc, parse.preamble.to)
  return end === state.doc.lineAt(end).to ? Math.min(end + 1, state.doc.length) : end
}

/** A body position whose line shows no source when the cursor rests there, for when a document opens. */
export function quietStart(state: EditorState, parse: VisualDoc): number {
  const start = bodyStart(state, parse)
  if (!parse.preamble) return start
  const nodes = parse.nodes
  let i = 0
  for (let pos = start; pos <= state.doc.length; ) {
    const line = state.doc.lineAt(pos)
    const rest = Math.max(pos, line.from)
    while (i < nodes.length && nodes[i].to < line.from) i++
    let busy = false
    for (let k = i; k < nodes.length && nodes[k].from <= line.to; k++) {
      const n = nodes[k]
      // Environment markers and comments show their source from anywhere on the line.
      const reach = n.kind === 'begin' || n.kind === 'end' || n.kind === 'comment' || n.kind === 'layout' || n.kind === 'declare' ? line.to : rest + INDENT.exec(line.text.slice(rest - line.from))![0].length
      if (n.to >= rest && n.from <= reach) busy = true
    }
    if (!busy) return rest
    pos = line.to + 1
  }
  return start
}

/** True when the cursor or selection has unfolded the preamble. */
export function selectionInPreamble(state: EditorState, parse: VisualDoc): boolean {
  // A cursor resting at the very start does not unfold it.
  if (!parse.preamble) return false
  const { to } = parse.preamble
  const closed = foldEnd(state.doc, to) === state.doc.lineAt(to).to
  return state.selection.ranges.some((r) => r.to > 0 && (closed ? r.from <= to : r.from < to))
}

/** Sorts spans and joins those that touch. */
export function mergeSpans(spans: Span[]): Span[] {
  const out: Span[] = []
  for (const s of [...spans].sort((a, b) => a.from - b.from)) {
    const last = out[out.length - 1]
    if (last && s.from <= last.to) last.to = Math.max(last.to, s.to)
    else if (s.to > s.from) out.push({ ...s })
  }
  return out
}

function subtract(spans: Span[], cut: Span): Span[] {
  const out: Span[] = []
  for (const s of spans) {
    if (cut.to <= s.from || cut.from >= s.to) {
      out.push(s)
      continue
    }
    if (s.from < cut.from) out.push({ from: s.from, to: cut.from })
    if (s.to > cut.to) out.push({ from: cut.to, to: s.to })
  }
  return out
}

/** Matches \begin and \end nodes with each other. */
export function envPairs(nodes: VNode[]): Map<VNode, VNode> {
  const pairs = new Map<VNode, VNode>()
  const open: Extract<VNode, { kind: 'begin' | 'end' }>[] = []
  for (const n of nodes) {
    if (n.kind === 'begin') open.push(n)
    else if (n.kind === 'end') {
      const at = open.findLastIndex((b) => b.name === n.name)
      if (at === -1) continue
      pairs.set(n, open[at]).set(open[at], n)
      open.length = at
    }
  }
  return pairs
}

/**
 * What to delete so that [from, to) disappears from the page and the rest stays valid:
 * markup whose text only partly goes away is kept, markup whose text is gone goes with it.
 * `anchor` is the cursor or selection the deletion starts from.
 */
export function cleanDeletion(state: EditorState, parse: VisualDoc, from: number, to: number, anchor: Span): Span[] {
  const text = (a: number, b: number) => state.sliceDoc(a, b)
  let spans: Span[] = [{ from, to }]
  const gone: Span[] = []
  let pairs: Map<VNode, VNode> | null = null
  // The cursor or the whole selection is in the command itself: its source is being edited on purpose.
  const editing = (n: Span) => n.from < anchor.from && anchor.to < n.to
  for (const node of parse.nodes) {
    if (node.from >= to) break
    if (node.to <= from) continue
    const w = wrapperOf(node, text)
    if (w) {
      const open = { from: w.from, to: w.contentFrom }
      const close = { from: w.contentTo, to: w.to }
      if (editing(open) || editing(close)) continue
      const inside = anchor.from >= w.contentFrom && anchor.to <= w.contentTo
      if (!inside && from <= w.contentFrom && to >= w.contentTo) gone.push({ from: w.from, to: w.to })
      else spans = subtract(subtract(spans, open), close)
    } else if (node.kind === 'begin' || node.kind === 'end') {
      // Without a partner it is plain source, and deleting it is the way to repair the document.
      if (node.stray) continue
      if (from <= node.from && to >= node.to) {
        pairs ??= envPairs(parse.nodes)
        const other = pairs.get(node)
        const orphaned = other ? other.from < from || other.to > to : node.name === 'document' && parse.preamble !== null && from >= parse.preamble.to
        if (orphaned) spans = subtract(spans, node)
      } else if (!editing(node)) spans = subtract(spans, node)
    } else if (!editing(node) && (node.from < from || node.to > to) && node.kind !== 'float' && node.kind !== 'comment') {
      gone.push({ from: node.from, to: node.to })
    }
  }
  if (parse.preamble && from < parse.preamble.to && to > parse.preamble.to) {
    const begin = { from: text(0, parse.preamble.to).lastIndexOf('\\begin'), to: parse.preamble.to }
    if (from >= begin.from) spans = subtract(spans, begin)
  }
  const comments = parse.nodes.filter((n) => n.kind === 'comment' && n.from <= to && n.to >= from)
  // Without its %, the rest of a comment would be printed. Deleting just the % is how to do that on purpose.
  for (const n of comments) if (n.to > to && n.from < to && n.from >= from && to - from > 1) spans = subtract(spans, { from: n.from, to: n.from + 1 })
  let out = mergeSpans([...spans, ...gone])
  // Without its line break, a comment would swallow the text that follows the deletion.
  for (const n of comments) {
    const cut = out.find((s) => s.from > n.from && s.from <= n.to && s.to > n.to)
    if (cut && text(cut.to, state.doc.lineAt(cut.to).to).trim() !== '') out = subtract(out, { from: n.to, to: n.to + 1 })
  }
  return withoutEmptyLists(state, parse, out)
}

/** Text before the first \item is an error, and so is a list without any: keep an \item for text that stays, or drop the empty list. */
function withoutEmptyLists(state: EditorState, parse: VisualDoc, spans: Span[]): Span[] {
  let out = spans
  if (!out.length) return out
  const deleted = (n: Span) => out.some((s) => s.from <= n.from && s.to >= n.to)
  const lost = parse.nodes.filter((n) => n.kind === 'item' && deleted(n))
  if (!lost.length) return out
  // Inner lists come first, so a list that only held an emptied one is seen as empty as well.
  for (const [a, b] of envPairs(parse.nodes)) {
    if (a.kind !== 'begin' || !a.list || a.to > lost[lost.length - 1].from || b.from < lost[0].to || deleted(a)) continue
    const inside = parse.nodes.filter((n): n is Extract<VNode, { kind: 'item' }> => n.kind === 'item' && n.from >= a.to && n.to <= b.from)
    const items = inside.filter((n) => n.depth === inside[0].depth)
    const kept = items.findIndex((n) => !deleted(n))
    if (!items.length || kept === 0) continue
    const end = kept === -1 ? b.from : items[kept].from
    let rest = ''
    let at = a.to
    for (const s of out) {
      if (s.to <= at || s.from >= end) continue
      rest += state.sliceDoc(at, Math.max(at, s.from))
      at = Math.max(at, s.to)
    }
    rest += state.sliceDoc(at, Math.max(at, end))
    if (rest.trim() !== '') out = subtract(out, items.at(kept === -1 ? -1 : kept - 1)!)
    else if (kept === -1) out = mergeSpans([...out, { from: a.from, to: b.to }])
  }
  return out
}

/** An edit, "nothing happens" (the key is used up), or null to leave the key to the default command. */
export type EditPlan = TransactionSpec | 'nothing' | null

const cursorAt = (pos: number): TransactionSpec => ({ selection: EditorSelection.cursor(pos), scrollIntoView: true, userEvent: 'select' })

/**
 * Plans Backspace (`forward` false) or Delete for one unit. `limit` is where a line deletion stops.
 * Returns null when the text around the cursor is plain, so the editor's own command can run.
 */
export function planDelete(state: EditorState, parse: VisualDoc, forward: boolean, unit: DeleteUnit, limit?: number): EditPlan {
  if (state.selection.ranges.length !== 1) return null
  const sel = state.selection.main
  const doc = state.doc
  const slice = (a: number, b: number) => doc.sliceString(a, b)
  const event = forward ? 'delete.forward' : 'delete.backward'

  const remove = (spans: Span[], cursor: number): TransactionSpec => {
    const changes = state.changes(spans as ChangeSpec[])
    return { changes, selection: EditorSelection.cursor(changes.mapPos(cursor, forward ? 1 : -1)), scrollIntoView: true, userEvent: event }
  }

  if (!sel.empty) {
    const spans = cleanDeletion(state, parse, sel.from, sel.to, sel)
    if (spans.length === 0 || (spans.length === 1 && spans[0].from === sel.from && spans[0].to === sel.to)) return null
    return { ...remove(spans, spans[0].from), userEvent: 'delete.selection' }
  }

  const c = sel.head
  const line = doc.lineAt(c)
  // Nodes on this line, plus any that enclose it. Markers without a partner are plain text here.
  const near = parse.nodes.filter((n) => n.from <= line.to && n.to >= line.from && !('stray' in n && n.stray))
  const wrappers = near.map((n) => ({ node: n, w: wrapperOf(n, slice) })).filter((x): x is { node: VNode; w: Wrapper } => x.w !== null)

  for (const { node, w } of wrappers) {
    if ((c > w.from && c < w.contentFrom) || (c > w.contentTo && c < w.to)) return null
    // An empty \textbf{} shows nothing worth keeping, so it goes in one step.
    if (c >= w.from && c <= w.to && w.contentTo >= w.contentFrom && slice(w.contentFrom, w.contentTo).trim() === '') {
      if ((forward ? c < w.to : c > w.from) || (c >= w.contentFrom && c <= w.contentTo)) return remove([w], w.from)
    }
  }
  // Line deletion ends at structure: bullets, environment markers and blocks that reach other lines.
  const stops = near.filter((n) => n.kind === 'item' || n.kind === 'begin' || n.kind === 'end')
  const edges = near.filter((n) => stops.includes(n) || ((n.from < line.from || n.to > line.to) && !wrapperOf(n, slice)))
  for (const n of near) {
    if (wrapperOf(n, slice) || n.kind === 'float') continue
    if (c > n.from && c < n.to) return null
  }

  // Walk away from the cursor over the visible text of this line.
  let pos = c
  let crossed = false
  const skipMarkup = () => {
    for (let moved = true; moved; ) {
      moved = false
      for (const { w } of wrappers) {
        for (const m of [{ from: w.from, to: w.contentFrom }, { from: w.contentTo, to: w.to }]) {
          if (m.to > m.from && (forward ? m.from : m.to) === pos) {
            pos = forward ? m.to : m.from
            moved = crossed = true
          }
        }
      }
    }
  }
  const heading = wrappers.find(({ node, w }) => node.kind === 'section' && w.contentFrom <= c && c <= w.contentTo)?.w
  const blankTo = (p: number) => {
    const l = doc.lineAt(p)
    return (forward ? slice(p, l.to) : slice(l.from, p)).trim() === ''
  }
  skipMarkup()
  if (heading && !forward && pos <= heading.from) {
    // Backspace at the start of a heading turns it back into text.
    return remove([{ from: heading.from, to: heading.contentFrom }, { from: heading.contentTo, to: heading.to }], c)
  }

  const objectAt = (p: number) => near.find((n) => !wrapperOf(n, slice) && n.kind !== 'float' && n.kind !== 'item' && n.kind !== 'begin' && n.kind !== 'end' && n.kind !== 'comment' && (forward ? n.from : n.to) === p)
  const floatAt = (p: number) => near.find((n) => n.kind === 'float' && (forward ? n.from : n.to) === p)
  const stopAt = (p: number) => stops.find((n) => (forward ? n.from : n.to) === p)

  if (forward && slice(line.from, pos).trim() === '') {
    // The indentation in front of a block is part of what is drawn.
    const at = pos + /^\s*/.exec(slice(pos, line.to))![0].length
    if (near.some((n) => n.from === at && (BLOCK_ATOMS.has(n.kind) || (n.kind === 'math' && n.display) || n.kind === 'begin' || n.kind === 'end'))) pos = at
  }
  const stop = stopAt(pos)
  if (stop?.kind === 'item' && !forward) return planJoinItem(state, parse, stop, c)
  const object = floatAt(pos) ?? objectAt(pos)
  if (object && isAtom(object, slice(object.from, object.to))) {
    return { selection: EditorSelection.range(object.from, object.to), scrollIntoView: true, userEvent: 'select' }
  }
  if (stop && stop.kind !== 'item') {
    if (forward) return 'nothing'
    const target = previousText(state, parse, line.number)
    return target === null ? 'nothing' : cursorAt(target)
  }
  if (blankTo(pos)) return planJoinLines(state, parse, forward, pos, crossed, c)

  let start = pos
  if (unit === 'line') {
    let end = limit ?? (forward ? line.to : line.from)
    for (const s of edges) end = forward ? (s.from >= pos ? Math.min(end, s.from) : end) : s.to <= pos ? Math.max(end, s.to) : end
    if (forward ? end <= pos : end >= pos) end = forward ? line.to : line.from
    pos = end
  } else {
    const categorize = state.charCategorizer(c)
    let cat: unknown = null
    let first = true
    for (;;) {
      const before = pos
      skipMarkup()
      if (first) start = pos
      if (pos === (forward ? line.to : line.from) || pos > line.to || pos < line.from || stopAt(pos)) {
        pos = before
        break
      }
      const obj = objectAt(pos)
      let next: number
      let nextCat: unknown
      let blank = false
      if (obj && (unit === 'word' || isGlyph(obj, slice(obj.from, obj.to)))) {
        next = forward ? obj.to : obj.from
        // A letter with an accent belongs to its word; other objects stand alone.
        nextCat = obj.kind === 'symbol' ? categorize(obj.text) : obj
        if (obj.kind === 'symbol' && /^\s+$/.test(obj.text)) blank = true
        crossed = true
      } else {
        next = findClusterBreak(line.text, pos - line.from, forward) + line.from
        const char = slice(Math.min(pos, next), Math.max(pos, next))
        blank = char === ' '
        nextCat = categorize(char)
      }
      if (cat !== null && nextCat !== cat) {
        pos = before
        break
      }
      if (!blank || !first) cat = nextCat
      first = false
      pos = next
      if (unit === 'char') break
    }
  }

  const a = Math.min(start, pos)
  const b = Math.max(start, pos)
  if (a === b) return null
  const spans = cleanDeletion(state, parse, a, b, { from: c, to: c })
  if (!crossed && (unit !== 'line' || pos === limit) && spans.length === 1 && spans[0].from === Math.min(c, pos) && spans[0].to === Math.max(c, pos)) return null
  if (spans.length === 0) return 'nothing'
  const last = spans[spans.length - 1]
  const inside = wrappers.some(({ w }) => c >= w.contentFrom && c <= w.contentTo)
  return remove(spans, forward || (inside && last.to === c) ? c : Math.max(spans[0].from, Math.min(pos, last.from)))
}

/** The end of the last line before `lineNumber` that holds more than an environment marker. */
function previousText(state: EditorState, parse: VisualDoc, lineNumber: number): number | null {
  const first = parse.preamble ? state.doc.lineAt(parse.preamble.to).number + 1 : 1
  for (let l = lineNumber - 1; l >= first; l--) {
    const line = state.doc.line(l)
    if (!markerLine(state, parse, l)) return line.to
  }
  return null
}

/** The \begin or \end that fills a line by itself. */
function markerLine(state: EditorState, parse: VisualDoc, lineNumber: number): Extract<VNode, { kind: 'begin' | 'end' }> | null {
  const line = state.doc.line(lineNumber)
  for (const n of parse.nodes) {
    if (n.from > line.to) break
    if ((n.kind === 'begin' || n.kind === 'end') && !n.stray && n.from >= line.from && n.to <= line.to) {
      return state.sliceDoc(line.from, n.from).trim() === '' && state.sliceDoc(n.to, line.to).trim() === '' ? n : null
    }
  }
  return null
}

/** Backspace at the start of a line or Delete at its end. */
function planJoinLines(state: EditorState, parse: VisualDoc, forward: boolean, pos: number, crossed: boolean, cursor: number): EditPlan {
  const doc = state.doc
  const line = doc.lineAt(pos)
  const other = forward ? line.number + 1 : line.number - 1
  if (other < 1 || other > doc.lines) return crossed ? 'nothing' : null
  const next = doc.line(other)
  const blank = line.text.trim() === ''
  const event = forward ? 'delete.forward' : 'delete.backward'
  const edit = (from: number, to: number, selection: EditorSelection | { anchor: number; head?: number }): TransactionSpec => ({ changes: { from, to }, selection, scrollIntoView: true, userEvent: event })

  const block = parse.nodes.find((n) => (BLOCK_ATOMS.has(n.kind) || (n.kind === 'math' && n.display)) && (forward ? n.from >= next.from && n.from <= next.to && state.sliceDoc(next.from, n.from).trim() === '' : n.to >= next.from && n.to <= next.to && state.sliceDoc(n.to, next.to).trim() === ''))
  const marker = markerLine(state, parse, other)

  if (forward) {
    const comment = parse.nodes.some((n) => n.kind === 'comment' && n.from >= line.from && n.to === line.to)
    // The next line would become part of the comment.
    if (comment && next.text.trim() !== '') return 'nothing'
    if (blank && line.number > 1 && (block || marker)) return edit(line.from, line.to + 1, { anchor: line.from })
    if (block) return { selection: EditorSelection.range(block.from, block.to), scrollIntoView: true, userEvent: 'select' }
    if (marker) return 'nothing'
    const indent = /^\s*/.exec(next.text)![0].length
    const item = parse.nodes.find((n) => n.kind === 'item' && n.from === next.from + indent)
    // The first item cannot move up into \begin{itemize}.
    if (item && markerLine(state, parse, line.number)) return 'nothing'
    if (item && !blank) return edit(line.to, item.to, { anchor: cursor })
    if (!crossed && !indent) return null
    return edit(line.to, next.from + indent, { anchor: cursor })
  }

  const removeLine = (selection: { anchor: number; head?: number }) => (blank ? edit(next.to, line.to, selection) : { selection: EditorSelection.range(selection.anchor, selection.head ?? selection.anchor), scrollIntoView: true, userEvent: 'select' })
  if (parse.preamble && next.from <= parse.preamble.to) {
    // Nothing above the first line of the body can be joined with it.
    return blank && line.number < doc.lines && !selectionInPreamble(state, parse) ? edit(line.from, line.to + 1, { anchor: line.from }) : 'nothing'
  }
  if (block) return removeLine({ anchor: block.from, head: block.to })
  if (marker) {
    const target = previousText(state, parse, line.number)
    if (target === null) return blank && line.number < doc.lines ? edit(line.from, line.to + 1, { anchor: line.from }) : 'nothing'
    return removeLine({ anchor: target })
  }
  // Joining a line onto a comment would hide it from the printed page.
  if (parse.nodes.some((n) => n.kind === 'comment' && n.from >= next.from && n.to === next.to)) return removeLine({ anchor: next.to })
  const indent = /^\s*/.exec(line.text)![0].length
  if (!crossed && !indent) return null
  const from = next.to
  const to = Math.min(line.from + indent, pos > line.from + indent ? pos : line.from + indent)
  return edit(from, to, { anchor: Math.max(from, cursor - (to - from)) })
}

/** Backspace right after a bullet: the item's text joins the item above, or leaves the list. */
function planJoinItem(state: EditorState, parse: VisualDoc, item: VNode, cursor: number): EditPlan {
  const doc = state.doc
  const line = doc.lineAt(item.from)
  if (state.sliceDoc(line.from, item.from).trim() !== '' || line.number === 1) return deleteMarker(item, cursor)
  const prev = doc.line(line.number - 1)
  const marker = markerLine(state, parse, prev.number)
  if (marker?.kind === 'begin' && marker.list) return liftItem(state, parse, item, cursor)
  const comment = parse.nodes.some((n) => n.kind === 'comment' && n.from >= prev.from && n.to === prev.to)
  // Keep the line break where joining would hide the text or glue it to other markup.
  if (marker || comment || prev.text.trim() === '') return deleteMarker(item, cursor)
  const itemText = state.sliceDoc(item.to, line.to).trim()
  return {
    changes: { from: prev.to, to: itemText === '' ? line.to : item.to },
    selection: { anchor: itemText === '' ? prev.to : cursor - (item.to - prev.to) },
    scrollIntoView: true,
    userEvent: 'delete.backward'
  }
}

function deleteMarker(item: VNode, cursor: number): TransactionSpec {
  return { changes: { from: item.from, to: item.to }, selection: { anchor: cursor - (item.to - item.from) }, scrollIntoView: true, userEvent: 'delete.backward' }
}

/**
 * Takes one item out of its list and turns it into ordinary text (or into an item of the
 * enclosing list), splitting the list around it when there are items on both sides.
 */
export function liftItem(state: EditorState, parse: VisualDoc, item: VNode, cursor: number, wrap: (text: string) => string = (t) => t): EditPlan {
  const doc = state.doc
  const pairs = envPairs(parse.nodes)
  let begin: Extract<VNode, { kind: 'begin' | 'end' }> | null = null
  for (const [a, b] of pairs) if (a.kind === 'begin' && a.list && a.from < item.from && b.to > item.to && (!begin || a.from > begin.from)) begin = a
  if (!begin) return null
  const end = pairs.get(begin) as Extract<VNode, { kind: 'begin' | 'end' }>
  const beginLine = doc.lineAt(begin.from)
  const endLine = doc.lineAt(end.from)
  const itemLine = doc.lineAt(item.from)
  if (!markerLine(state, parse, beginLine.number) || !markerLine(state, parse, endLine.number) || doc.sliceString(itemLine.from, item.from).trim() !== '') return null

  // The item runs until the next item of the same list; nested lists belong to it.
  const inner = (n: VNode) => [...pairs].some(([a, b]) => a.kind === 'begin' && a.list && a.from > begin!.from && b.to < end.to && a.from < n.from && b.to > n.to)
  const siblings = parse.nodes.filter((n) => n.kind === 'item' && n.from > begin!.from && n.to <= end.from && !inner(n))
  const after = siblings.find((n) => n.from > item.from)
  const before = siblings.some((n) => n.from < item.from)
  const stopLine = after ? doc.lineAt(after.from) : endLine
  if (after && doc.sliceString(stopLine.from, after.from).trim() !== '') return null
  if (stopLine.from <= itemLine.from) return null

  const outer = [...pairs].some(([a, b]) => a.kind === 'begin' && a.list && a.from < begin!.from && b.to > end.to)
  const indent = /^\s*/.exec(beginLine.text)![0]
  const marker = outer ? '\\item ' : ''
  const body = doc.sliceString(item.to, stopLine.from - 1)
  const from = before ? itemLine.from : beginLine.from
  const to = after ? stopLine.from : endLine.to
  const head = before ? `${indent}\\end{${end.name}}\n` : ''
  const tail = after ? `\n${doc.sliceString(beginLine.from, beginLine.to)}\n` : ''
  const wrapped = wrap(body)
  const insert = `${head}${indent}${marker}${wrapped}${tail}`
  const offset = Math.max(0, wrapped.indexOf(body)) + Math.max(0, Math.min(cursor - item.to, body.length))
  return {
    changes: { from, to, insert },
    selection: { anchor: from + head.length + indent.length + marker.length + offset },
    scrollIntoView: true,
    userEvent: 'delete.backward'
  }
}

/** The innermost list around a position, with its item there. */
export function itemAt(parse: VisualDoc, pos: number): { item: Extract<VNode, { kind: 'item' }>; begin: VNode; end: VNode } | null {
  let list: [VNode, VNode] | null = null
  for (const [a, b] of envPairs(parse.nodes)) if (a.kind === 'begin' && a.list && a.to <= pos && b.from >= pos && (!list || a.from > list[0].from)) list = [a, b]
  if (!list) return null
  // The last item before the cursor may sit in a nested list that has ended already.
  const own = parse.nodes.filter((n): n is Extract<VNode, { kind: 'item' }> => n.kind === 'item' && n.from > list![0].from && n.to <= pos)
  const item = own.findLast((n) => n.depth === own[0].depth)
  return item ? { item, begin: list[0], end: list[1] } : null
}

/**
 * Plans Enter: a new bullet inside lists, a new line below a heading rather than inside its
 * braces, and bold text that ends (or is split) at the break, since \textbf cannot span
 * paragraphs. With `listsOnly`, as in the code editor, only the end of an item counts.
 */
export function planEnter(state: EditorState, parse: VisualDoc, listsOnly = false): EditPlan {
  const { main, ranges } = state.selection
  if (ranges.length !== 1 || !main.empty) return null
  const slice = (a: number, b: number) => state.sliceDoc(a, b)
  const c = main.head
  const line = state.doc.lineAt(c)
  const indent = INDENT.exec(line.text)![0]
  const insert = (from: number, to: number, text: string, cursor = text.length): TransactionSpec => ({
    changes: { from, to, insert: text },
    selection: EditorSelection.cursor(from + cursor),
    scrollIntoView: true,
    userEvent: 'input'
  })

  let pos = c
  let close = ''
  let reopen = ''
  const around: { node: VNode; w: Wrapper }[] = []
  for (const node of parse.nodes) {
    if (node.from >= c) break
    if (node.to <= c) continue
    const w = wrapperOf(node, slice)
    if (w && c >= w.contentFrom && c <= w.contentTo) around.unshift({ node, w })
    // Inside code, math, a table or a command: a plain line break.
    else if (node.kind !== 'float') return null
  }
  if (listsOnly && slice(c, line.to).trim() !== '') return null

  if (!listsOnly) {
    for (const { node, w } of around) {
      if (node.kind === 'styled' || node.kind === 'letter') continue
      if (node.kind === 'section') {
        let after = w.to
        for (const n of parse.nodes) if (n.kind === 'label' && n.from === after) after = n.to
        const title = slice(w.contentFrom, w.contentTo)
        if (title.trim() === '') return { ...insert(w.from, w.to, ''), userEvent: 'delete' }
        if (pos <= w.contentFrom) return insert(w.from, w.from, `\n${indent}`, 1 + indent.length + c - w.from)
        const tail = slice(pos, w.contentTo)
        if (tail.trim() === '') return insert(after, after, `\n${indent}`)
        const head = `${close}${slice(w.contentTo, w.to)}${slice(w.to, after)}\n${indent}`
        return insert(pos, after, `${head}${reopen}${tail.trimStart()}`, head.length + reopen.length)
      }
      if (slice(pos, w.contentTo).trim() === '' && !close) pos = w.to
      else if (slice(w.contentFrom, pos).trim() === '' && !close) pos = w.from
      else if (node.kind === 'format') {
        close += slice(w.contentTo, w.to)
        reopen = slice(w.from, w.contentFrom) + reopen
      } else return null
    }
  }

  const at = itemAt(parse, pos)
  if (at && !parse.nodes.some((n) => (n.kind === 'begin' || n.kind === 'end') && n.from >= at.item.to && n.to <= pos)) {
    const { item, end } = at
    const next = parse.nodes.find((n) => n.from >= item.to && (n.kind === 'item' || n.kind === 'begin' || n === end))
    if (next && next.kind !== 'begin' && slice(item.to, next.from).trim() === '' && item.label === undefined) {
      const lifted = liftItem(state, parse, item, c)
      if (lifted) return lifted
    }
    const itemLine = state.doc.lineAt(item.from)
    const marker = `${close}\n${INDENT.exec(itemLine.text)![0]}\\item${item.list === 'description' ? '[] ' : ' '}`
    const space = INDENT.exec(slice(pos, state.doc.lineAt(pos).to))![0].length
    return insert(pos, pos + space, marker + reopen, item.list === 'description' ? marker.length - 2 : undefined)
  }
  if (listsOnly || (pos === c && !close)) return null
  const text = `${close}\n${indent}`
  return insert(pos, pos + INDENT.exec(slice(pos, state.doc.lineAt(pos).to))![0].length, text + reopen)
}
