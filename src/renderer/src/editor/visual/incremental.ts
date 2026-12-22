import type { ChangeSet, Text } from '@codemirror/state'
import type { VisualDoc, VNode } from '@shared/visualParse'

/**
 * Shortcuts for the common edits of a long document: a typed letter moves what is already
 * parsed, and a moved cursor redraws only the part of the page around it. Both give exactly
 * what starting over would give (test/visualIncremental.test.mts), or step aside.
 */

export interface Span {
  from: number
  to: number
}

/** Index of the first span that starts at or after a position. */
export function firstFrom(spans: readonly Span[], pos: number): number {
  let low = 0
  let high = spans.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (spans[mid].from < pos) low = mid + 1
    else high = mid
  }
  return low
}

const reaches = new WeakMap<VisualDoc, Float64Array>()

/** For each node, how far it and the nodes before it reach. */
function reachOf(parse: VisualDoc): Float64Array {
  let reach = reaches.get(parse)
  if (!reach) {
    reach = new Float64Array(parse.nodes.length)
    let max = 0
    for (let i = 0; i < reach.length; i++) reach[i] = max = Math.max(max, parse.nodes[i].to)
    reaches.set(parse, reach)
  }
  return reach
}

/** Indexes of the nodes that touch [from, to], in order. */
export function nodesNear(parse: VisualDoc, from: number, to: number): number[] {
  const reach = reachOf(parse)
  const out: number[] = []
  for (let i = firstFrom(parse.nodes, to + 1) - 1; i >= 0 && reach[i] >= from; i--) if (parse.nodes[i].to >= from) out.push(i)
  return out.reverse()
}

const PLAIN = /^[\p{L}\p{N} ,;:.!?()]*$/u
const OPEN_ARGUMENT = /^\s*(?:(?:\{[^{}]*\}|\[[^\]]*\])\s*)*[{[][^}\]]*$/
const WORD = /[\p{L}\p{N}]$/u

/**
 * The parse after a change, when that only adds or removes ordinary characters inside a
 * piece of text: everything keeps its meaning and moves along. Null when it has to be parsed.
 */
export function shiftParse(parse: VisualDoc, before: Text, changes: ChangeSet): VisualDoc | null {
  let count = 0
  let from = 0
  let to = 0
  let added = ''
  changes.iterChanges((fromA, toA, _fromB, _toB, insert) => {
    count++
    from = fromA
    to = toA
    added = insert.length > 100 ? '\n' : insert.toString()
  })
  if (count !== 1 || to - from > 100 || from <= (parse.preamble?.to ?? -1)) return null
  const line = before.lineAt(from)
  if (to > line.to || !PLAIN.test(added) || !PLAIN.test(line.text.slice(from - line.from, to - line.from))) return null
  // The change continues a word, and that word is not the name of a command.
  const head = line.text.slice(0, from - line.from)
  if (!WORD.test(head) || /\\[A-Za-z@]*$|\\(?:begin|end)\s*\{[^}]*$/.test(head)) return null
  // Arguments that made no sense may do so now: \textcolor{re|}{...}
  const command = parse.unknown[firstFrom(parse.unknown, from) - 1]
  if (command && from - command.to < 500 && OPEN_ARGUMENT.test(before.sliceString(command.to, from))) return null
  if ([...parse.verbatim, ...parse.copied].some((s) => s.from <= to && s.to >= from)) return null
  const near = nodesNear(parse, from, to)
  for (const i of near) {
    const n = parse.nodes[i]
    const inner = 'contentFrom' in n ? { from: n.contentFrom, to: n.contentTo } : n.kind === 'float' ? { from: n.bodyFrom, to: n.bodyTo } : null
    // Text at the edge of a command, or that a command was built from.
    if (!inner || from <= inner.from || to >= inner.to) return null
  }
  const delta = added.length - (to - from)
  if (delta === 0) return parse
  const move = (pos: number) => (pos >= to ? pos + delta : pos)
  const nodes = parse.nodes.slice()
  const start = firstFrom(nodes, from)
  for (let i = start; i < nodes.length; i++) nodes[i] = moveNode(nodes[i], move)
  for (const i of near) if (i < start) nodes[i] = moveNode(nodes[i], move)
  // Declarations reach further than their own source.
  for (let i = 0; i < start; i++) {
    const n = nodes[i]
    if (n.kind === 'declare' && n.scopeTo >= to) nodes[i] = moveNode(n, move)
  }
  const spans = (list: Span[]) => {
    const at = firstFrom(list, from)
    return at === list.length ? list : [...list.slice(0, at), ...list.slice(at).map((s) => ({ from: move(s.from), to: move(s.to) }))]
  }
  return { ...parse, nodes, verbatim: spans(parse.verbatim), unknown: spans(parse.unknown), copied: spans(parse.copied), indents: spans(parse.indents) }
}

function moveNode(node: VNode, move: (pos: number) => number): VNode {
  const out = { ...node, from: move(node.from), to: move(node.to) }
  if ('contentFrom' in out) {
    out.contentFrom = move(out.contentFrom)
    out.contentTo = move(out.contentTo)
  } else if (out.kind === 'float') {
    out.bodyFrom = move(out.bodyFrom)
    out.bodyTo = move(out.bodyTo)
  } else if (out.kind === 'declare') out.scopeTo = move(out.scopeTo)
  return out
}

const groups = new WeakMap<VisualDoc, Span[]>()

/** Stretches of the document that are drawn together: environments, scopes of declarations and commands. */
function groupsOf(parse: VisualDoc, end: number): Span[] {
  let merged = groups.get(parse)
  if (merged) return merged
  const spans: Span[] = []
  const open: { name: string; from: number }[] = []
  for (const n of parse.nodes) {
    spans.push({ from: n.from, to: n.kind === 'declare' ? Math.max(n.to, n.scopeTo) : n.to })
    if (n.kind === 'begin') open.push(n)
    else if (n.kind === 'end' && open[open.length - 1]?.name === n.name) spans.push({ from: open.pop()!.from, to: n.to })
  }
  // An environment without its end changes everything after it.
  for (const n of open) spans.push({ from: n.from, to: end })
  spans.push(...parse.verbatim)
  spans.sort((a, b) => a.from - b.from)
  merged = []
  for (const s of spans) {
    const last = merged[merged.length - 1]
    if (last && s.from <= last.to) last.to = Math.max(last.to, s.to)
    else merged.push({ ...s })
  }
  groups.set(parse, merged)
  return merged
}

/** The lines around a position that can be drawn without looking at the rest of the document. */
export function regionAround(doc: Text, parse: VisualDoc, from: number, to: number): Span {
  const merged = groupsOf(parse, doc.length)
  let a = doc.lineAt(from)
  let b = doc.lineAt(to)
  for (;;) {
    while (a.number > 1 && a.text.trim() !== '') a = doc.line(a.number - 1)
    while (b.number < doc.lines && b.text.trim() !== '') b = doc.line(b.number + 1)
    let i = firstFrom(merged, a.from)
    if (i > 0 && merged[i - 1].to >= a.from) i--
    let low = a.from
    let high = b.to
    for (; i < merged.length && merged[i].from <= high; i++) {
      low = Math.min(low, merged[i].from)
      high = Math.max(high, merged[i].to)
    }
    if (low >= a.from && high <= b.to) return { from: a.from, to: b.to }
    if (low < a.from) a = doc.lineAt(low)
    if (high > b.to) b = doc.lineAt(high)
  }
}
