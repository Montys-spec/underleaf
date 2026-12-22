import { deleteCharBackward, deleteCharForward, deleteGroupBackward, deleteGroupForward, deleteLineBoundaryBackward, deleteLineBoundaryForward, deleteToLineEnd } from '@codemirror/commands'
import { EditorSelection, EditorState, type Extension, Prec, type Range, RangeSet, StateEffect, StateField, type Text, type Transaction, type TransactionSpec } from '@codemirror/state'
import { type Command, Decoration, type DecorationSet, EditorView, type KeyBinding, keymap } from '@codemirror/view'
import { parseVisual, type VisualDoc, type VNode } from '@shared/visualParse'
import { bodyStart, cleanDeletion, type DeleteUnit, planDelete, planEnter, quietStart, selectionInPreamble } from './edits'
import { macrosKeyFor, renderInline } from './render'
import {
  BulletWidget,
  ChipWidget,
  CommentWidget,
  EnvWidget,
  type FloatContent,
  FloatWidget,
  FootnoteMarker,
  ImageWidget,
  type ImageSource,
  IncludeWidget,
  MathWidget,
  PageBreakWidget,
  PreambleWidget,
  RuleWidget,
  TableWidget,
  TextWidget,
  TitlepageDividerWidget,
  TitleWidget
} from './widgets'

/**
 * The visual editor: renders LaTeX structure in place (headings, formatting, math,
 * lists, figures, tables, rules, includes, centering) while the document stays plain LaTeX.
 * Whatever the cursor is in shows its source again, so it can be edited directly.
 */

const togglePreamble = StateEffect.define<boolean>()
export const refreshVisualMacros = StateEffect.define<null>()

interface VisualState {
  parse: VisualDoc
  macros: Record<string, string>
  macrosKey: string
  preambleOpen: boolean
  touchedSig: string
  decorations: DecorationSet
  atomic: RangeSet<Decoration>
}

const hidden = Decoration.replace({})
const ENV_PLAIN = new Set(['document', 'center', 'flushleft', 'flushright', 'minipage', 'multicols', 'small', 'footnotesize', 'adjustbox', 'landscape'])
const ENV_HEADINGS = new Set(['abstract'])

function isDecorativeComment(commentText: string): boolean {
  const body = commentText.replace(/^%+/, '').trim()
  return body.length >= 3 && /^[-=*#~_\s]+$/.test(body)
}

function bulletFor(node: Extract<VNode, { kind: 'item' }>, macros: Record<string, string>, macrosKey: string): { html: string; custom: boolean } {
  if (node.label !== undefined) return { html: renderInline(node.label, macros, macrosKey) || '•', custom: true }
  // LaTeX numbers nested enumerate levels 1., (a), i., A. and bullets itemize levels •, –, ∗, ·.
  const level = Math.min(node.level - 1, 3)
  if (node.list === 'enumerate') {
    const n = node.index
    return { html: [`${n}.`, `(${String.fromCharCode(96 + n)})`, `${roman(n)}.`, `${String.fromCharCode(64 + n)}.`][level], custom: false }
  }
  return { html: ['•', '–', '∗', '·'][level], custom: false }
}

function roman(n: number): string {
  const table: [number, string][] = [[10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]
  let out = ''
  for (const [v, s] of table) while (n >= v) (out += s), (n -= v)
  return out
}

/** True when [from, to) covers whole lines (ignoring surrounding whitespace), so it can be a block. */
function wholeLines(doc: Text, from: number, to: number): boolean {
  const a = doc.lineAt(from)
  const b = doc.lineAt(to)
  return doc.sliceString(a.from, from).trim() === '' && doc.sliceString(to, b.to).trim() === ''
}

/** Nodes drawn as blocks when they fill their lines, which hides the indentation around them too. */
const BLOCKS = new Set<VNode['kind']>(['rule', 'include', 'table', 'float', 'maketitle'])

/** Where the cursor must be for a node to show its source: anywhere its widget would cover. */
function touchRange(doc: Text, node: VNode): { from: number; to: number } {
  if (!(BLOCKS.has(node.kind) || (node.kind === 'math' && node.display)) || !wholeLines(doc, node.from, node.to)) return node
  return { from: doc.lineAt(node.from).from, to: doc.lineAt(node.to).to }
}

/**
 * Computes a compact signature of which visual nodes (or their lines, for line-scoped nodes)
 * are currently touched by the selection. If unchanged across cursor moves, `build()` can be skipped.
 */
function touchedSignature(state: EditorState, parse: VisualDoc, preambleOpen: boolean): string {
  const doc = state.doc
  const sel = state.selection.ranges
  let sig = ''
  let skipUntil = 0
  if (parse.preamble) {
    const inPreamble = selectionInPreamble(state, parse)
    sig += inPreamble ? 'P1:' : 'P0:'
    if (!preambleOpen && !inPreamble) {
      skipUntil = doc.lineAt(parse.preamble.to).to
    }
  }
  const selLineRanges = sel.map((r) => ({
    from: doc.lineAt(r.from).from,
    to: doc.lineAt(r.to).to
  }))
  const nodes = parse.nodes
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    if (n.from < skipUntil) continue
    if (n.kind === 'begin' || n.kind === 'end' || n.kind === 'comment') {
      if (selLineRanges.some((lr) => lr.from <= n.to && lr.to >= n.from)) {
        sig += `${i},`
      }
    } else if (n.kind === 'layout') {
      if (selLineRanges.some((lr) => lr.from <= n.to && lr.to >= n.from)) sig += `${i}L,`
      if (sel.some((r) => r.from <= n.to && r.to >= n.from)) sig += `${i}N,`
    } else {
      const { from, to } = touchRange(doc, n)
      if (sel.some((r) => r.from <= to && r.to >= from)) sig += `${i},`
    }
  }
  return sig
}

function build(
  state: EditorState,
  parse: VisualDoc,
  macros: Record<string, string>,
  macrosKey: string,
  preambleOpen: boolean,
  images: ImageSource,
  onOpenInclude?: (target: string) => void
): Pick<VisualState, 'decorations' | 'atomic'> {
  const doc = state.doc
  const text = (from: number, to: number) => doc.sliceString(from, to)
  const ranges: Range<Decoration>[] = []
  const atomic: Range<Decoration>[] = []
  const sel = state.selection.ranges
  const touched = (from: number, to: number) => sel.some((r) => r.from <= to && r.to >= from)

  const replace = (from: number, to: number, deco: Decoration = hidden) => {
    if (to <= from && !(deco.spec.widget && to === from)) return
    ranges.push(deco.range(from, to))
    atomic.push(hidden.range(from, to))
  }
  const lineClass = (pos: number, cls: string, style?: string) => {
    const line = doc.lineAt(pos)
    ranges.push(Decoration.line({ class: cls, attributes: style ? { style } : undefined }).range(line.from))
  }
  const block = (from: number, to: number, widget: Decoration['spec']['widget']) => {
    if (wholeLines(doc, from, to)) {
      const a = doc.lineAt(from)
      const b = doc.lineAt(to)
      replace(a.from, b.to, Decoration.replace({ widget, block: true }))
    } else {
      replace(from, to, Decoration.replace({ widget }))
    }
  }

  // The preamble collapses into one line until opened (or until the cursor goes into it).
  let skipUntil = 0
  if (parse.preamble) {
    const { from, to } = parse.preamble
    const lastLine = doc.lineAt(to)
    if (!preambleOpen && !selectionInPreamble(state, parse)) {
      replace(from, lastLine.to, Decoration.replace({ widget: new PreambleWidget(lastLine.number, false, toggleFold), block: true }))
      skipUntil = lastLine.to
    } else {
      ranges.push(Decoration.widget({ widget: new PreambleWidget(lastLine.number, true, toggleFold), block: true, side: -1 }).range(0))
      for (let l = 1; l <= lastLine.number; l++) ranges.push(Decoration.line({ class: 'cm-v-preamble-line' }).range(doc.line(l).from))
    }
  }

  // Track pure decorative comment lines (`% ========`) so adjacent header comments render cleanly.
  const decorativeCommentLines = new Set<number>()
  for (const node of parse.nodes) {
    if (node.from < skipUntil || node.kind !== 'comment') continue
    const line = doc.lineAt(node.from)
    if (text(line.from, node.from).trim() === '' && isDecorativeComment(node.text)) {
      decorativeCommentLines.add(line.number)
    }
  }

  // Lines holding only spacing commands (\vspace{10pt}, \par, \centering) shrink to a small gap.
  const quiet = new Map<number, VNode[]>()
  for (const node of parse.nodes) {
    if (node.from < skipUntil || (node.kind !== 'layout' && node.kind !== 'comment')) continue
    const ln = doc.lineAt(node.from).number
    const arr = quiet.get(ln)
    if (arr) arr.push(node)
    else quiet.set(ln, [node])
  }
  const gapLines = new Set<number>()
  for (const [ln, onLine] of quiet) {
    const line = doc.line(ln)
    if (onLine.some((n) => n.kind !== 'layout' || n.effect === 'pagebreak')) continue
    let rest = line.text
    for (const n of [...onLine].sort((a, b) => b.from - a.from)) rest = rest.slice(0, n.from - line.from) + rest.slice(Math.min(n.to, line.to) - line.from)
    if (rest.trim() !== '' || touched(line.from, line.to)) continue
    gapLines.add(ln)
    lineClass(line.from, 'cm-v-gap')
  }

  // Track open environments for body styling, titlepage framing, and centering (\begin{center} / \centering).
  const envStack: { name: string; line: number; centered: boolean }[] = []
  const allEnvStack: { name: string; line: number; centeredFrom?: number }[] = []
  const centeredLines = new Set<number>()
  const nodes = parse.nodes

  for (let idx = 0; idx < nodes.length; idx++) {
    const node = nodes[idx]
    if (node.from < skipUntil) continue
    const reach = touchRange(doc, node)
    const isTouched = touched(reach.from, reach.to)

    switch (node.kind) {
      case 'section': {
        lineClass(node.from, `cm-v-h cm-v-h${node.level}`)
        if (!isTouched) {
          replace(node.from, node.contentFrom)
          replace(node.contentTo, node.to)
        }
        break
      }
      case 'format': {
        if (node.contentTo > node.contentFrom) ranges.push(Decoration.mark({ class: `cm-v-${node.style}` }).range(node.contentFrom, node.contentTo))
        if (!isTouched) {
          replace(node.from, node.contentFrom)
          replace(node.contentTo, node.to)
        }
        break
      }
      case 'footnote': {
        if (node.contentTo > node.contentFrom) ranges.push(Decoration.mark({ class: 'cm-v-footnote' }).range(node.contentFrom, node.contentTo))
        if (!isTouched) {
          replace(node.from, node.contentFrom, Decoration.replace({ widget: new FootnoteMarker() }))
          replace(node.contentTo, node.to)
        }
        break
      }
      case 'caption': {
        if (!isTouched) {
          replace(node.from, node.contentFrom, Decoration.replace({ widget: new TextWidget('Caption: ', 'cm-v-caption-label') }))
          replace(node.contentTo, node.to)
        }
        break
      }
      case 'link': {
        if (node.contentTo > node.contentFrom) ranges.push(Decoration.mark({ class: 'cm-v-link', attributes: { title: node.url } }).range(node.contentFrom, node.contentTo))
        if (!isTouched) {
          replace(node.from, node.contentFrom)
          replace(node.contentTo, node.to)
        }
        break
      }
      case 'ref':
      case 'cite':
        if (!isTouched) replace(node.from, node.to, Decoration.replace({ widget: new ChipWidget(node.kind, node.keys.join(', '), node.from) }))
        break
      case 'label':
        if (!isTouched) replace(node.from, node.to, Decoration.replace({ widget: new ChipWidget('label', node.name, node.from) }))
        break
      case 'symbol':
        if (!isTouched) replace(node.from, node.to, Decoration.replace({ widget: new TextWidget(node.text) }))
        break
      case 'rule':
        if (!isTouched) block(node.from, node.to, new RuleWidget(node.width, node.from))
        break
      case 'include':
        if (!isTouched) block(node.from, node.to, new IncludeWidget(node.command, node.target, onOpenInclude, node.from))
        break
      case 'math': {
        if (!isTouched) {
          const widget = new MathWidget(node.tex, node.display, macros, macrosKey, node.from)
          if (node.display) block(node.from, node.to, widget)
          else replace(node.from, node.to, Decoration.replace({ widget }))
          skipUntil = Math.max(skipUntil, node.to)
        } else {
          ranges.push(Decoration.mark({ class: 'cm-v-math-source' }).range(node.from, node.to))
          if (node.display) {
            // While editing display math, show the rendered result underneath.
            const end = doc.lineAt(node.to).to
            ranges.push(Decoration.widget({ widget: new MathWidget(node.tex, true, macros, macrosKey, node.from, true), block: true, side: 1 }).range(end))
          }
        }
        break
      }
      case 'graphic':
        if (!isTouched) replace(node.from, node.to, Decoration.replace({ widget: new ImageWidget(node.path, node.options, images, node.from) }))
        break
      case 'table':
        if (!isTouched) {
          block(node.from, node.to, new TableWidget(node.rows, node.colAligns, Boolean(node.hasRules), macros, macrosKey, node.from))
          skipUntil = Math.max(skipUntil, node.to)
        }
        break
      case 'float': {
        if (isTouched) break
        // Nodes are emitted in source order, so scan only forward within [bodyFrom, bodyTo].
        let caption: Extract<VNode, { kind: 'caption' }> | undefined
        let label: Extract<VNode, { kind: 'label' }> | undefined
        const graphics: { path: string; options: string }[] = []
        const tables: FloatContent['tables'] = []
        for (let j = idx + 1; j < nodes.length && nodes[j].from <= node.bodyTo; j++) {
          const inner = nodes[j]
          if (inner.from < node.bodyFrom || inner.to > node.bodyTo) continue
          if (inner.kind === 'caption' && !caption) caption = inner
          else if (inner.kind === 'label' && !label) label = inner
          else if (inner.kind === 'graphic') graphics.push({ path: inner.path, options: inner.options })
          else if (inner.kind === 'table') tables.push({ rows: inner.rows, colAligns: inner.colAligns, hasRules: inner.hasRules })
        }
        const content: FloatContent = {
          kind: node.name.startsWith('table') ? 'table' : 'figure',
          graphics,
          tables,
          caption: caption ? text(caption.contentFrom, caption.contentTo) : null,
          label: label?.name ?? null
        }
        block(node.from, node.to, new FloatWidget(content, macros, macrosKey, images, node.from))
        skipUntil = Math.max(skipUntil, node.to)
        break
      }
      case 'item': {
        const bullet = bulletFor(node, macros, macrosKey)
        lineClass(node.from, 'cm-v-li', `--v-depth: ${node.depth}`)
        if (!isTouched) replace(node.from, node.to, Decoration.replace({ widget: new BulletWidget(bullet.html, bullet.custom) }))
        break
      }
      case 'begin':
      case 'end': {
        const line = doc.lineAt(node.from)
        const onLine = touched(line.from, line.to)
        const isTitlepage = node.name === 'titlepage'
        if (node.kind === 'begin') {
          allEnvStack.push({ name: node.name, line: line.number, centeredFrom: node.name === 'center' ? line.number + 1 : undefined })
          if (!node.list && !ENV_PLAIN.has(node.name) && !isTitlepage) {
            envStack.push({ name: node.name, line: line.number, centered: false })
          }
        }
        if (node.kind === 'end') {
          if (allEnvStack.length && allEnvStack[allEnvStack.length - 1].name === node.name) {
            const openAll = allEnvStack.pop()!
            if (openAll.centeredFrom !== undefined) {
              for (let l = openAll.centeredFrom; l < line.number; l++) centeredLines.add(l)
            }
            if (isTitlepage) {
              for (let l = openAll.line + 1; l < line.number; l++) {
                ranges.push(Decoration.line({ class: 'cm-v-titlepage-line' }).range(doc.line(l).from))
              }
            }
          }
          if (!node.list && !isTitlepage && envStack.length && envStack[envStack.length - 1].name === node.name) {
            const open = envStack.pop()!
            // Mark the environment's body with a rule so it reads as one block.
            for (let l = open.line + 1; l < line.number; l++) {
              ranges.push(Decoration.line({ class: `cm-v-env-body ${ENV_HEADINGS.has(node.name) ? 'cm-v-env-abstract' : ''}` }).range(doc.line(l).from))
            }
          }
        }
        if (onLine) {
          ranges.push(Decoration.mark({ class: 'cm-v-env-source' }).range(node.from, node.to))
          break
        }
        const alone = wholeLines(doc, node.from, node.to)
        if (isTitlepage) {
          const widget = new TitlepageDividerWidget(node.kind === 'begin' ? 'start' : 'end', node.from)
          if (alone) replace(line.from, line.to, Decoration.replace({ widget, block: true }))
          else replace(node.from, node.to, Decoration.replace({ widget }))
        } else if (node.kind === 'begin' && !node.list && !ENV_PLAIN.has(node.name)) {
          const widget = new EnvWidget(node.name, node.title, macros, macrosKey, node.from)
          if (alone) replace(line.from, line.to, Decoration.replace({ widget, block: true }))
          else replace(node.from, node.to, Decoration.replace({ widget }))
        } else if (alone) {
          // List, center, and end markers have nothing to show; the whole line folds away.
          replace(line.from, line.to, Decoration.replace({ block: true }))
        } else {
          replace(node.from, node.to)
        }
        break
      }
      case 'styled': {
        const cls = node.styles.map((st) => `cm-v-${st}`).join(' ')
        // Gently cap extreme font-size declarations (\Huge, \LARGE) so cover pages stay balanced.
        const clampedSize = node.size ? Math.min(node.size, 1.85) : undefined
        if (node.contentTo > node.contentFrom && (cls || clampedSize)) {
          ranges.push(
            Decoration.mark({
              class: cls,
              attributes: clampedSize ? { style: `font-size: ${clampedSize.toFixed(2)}em` } : undefined
            }).range(node.contentFrom, node.contentTo)
          )
        }
        if (!isTouched) {
          replace(node.from, node.contentFrom)
          replace(node.contentTo, node.to)
        }
        break
      }
      case 'comment': {
        const line = doc.lineAt(node.from)
        if (touched(line.from, line.to)) {
          ranges.push(Decoration.mark({ class: 'cm-v-comment-source' }).range(node.from, node.to))
          break
        }
        const wholeLine = text(line.from, node.from).trim() === ''
        if (wholeLine && decorativeCommentLines.has(line.number)) {
          // Collapse decorative `% ========` divider lines quietly instead of stacking dashed bars.
          replace(line.from, line.to, Decoration.replace({ block: true }))
          break
        }
        const isBanner = wholeLine && (decorativeCommentLines.has(line.number - 1) || decorativeCommentLines.has(line.number + 1))
        if (wholeLine) lineClass(node.from, isBanner ? 'cm-v-comment-line cm-v-comment-banner' : 'cm-v-comment-line')
        replace(node.from, node.to, Decoration.replace({ widget: new CommentWidget(node.text, wholeLine, isBanner, node.from) }))
        break
      }
      case 'layout': {
        const line = doc.lineAt(node.from)
        if (node.effect === 'right') lineClass(node.from, 'cm-v-right')
        if (node.effect === 'center') {
          if (allEnvStack.length > 0) {
            const top = allEnvStack[allEnvStack.length - 1]
            if (top.centeredFrom === undefined) top.centeredFrom = line.number
          } else {
            centeredLines.add(line.number)
          }
        }
        if (gapLines.has(line.number)) replace(node.from, node.to)
        else if (!isTouched) replace(node.from, node.to, node.effect === 'pagebreak' ? Decoration.replace({ widget: new PageBreakWidget(node.from) }) : hidden)
        break
      }
      case 'maketitle':
        if (!isTouched) block(node.from, node.to, new TitleWidget(parse.title, parse.author, parse.date, macros, macrosKey, node.from))
        break
    }
  }

  for (const ln of centeredLines) {
    if (ln >= 1 && ln <= doc.lines) {
      ranges.push(Decoration.line({ class: 'cm-v-center' }).range(doc.line(ln).from))
    }
  }

  return { decorations: Decoration.set(ranges, true), atomic: RangeSet.of(atomic, true) }
}

let imageSource: ImageSource = { load: async () => null }
let projectMacrosGetter: () => Record<string, string> = () => ({})
let openIncludeHandler: ((target: string) => void) | undefined

function mergeMacros(parse: VisualDoc): { macros: Record<string, string>; macrosKey: string } {
  const proj = projectMacrosGetter()
  const macros = Object.keys(proj).length ? { ...proj, ...parse.macros } : parse.macros
  return { macros, macrosKey: macrosKeyFor(macros) }
}

const visualField = StateField.define<VisualState>({
  create(state) {
    const parse = parseVisual(state.doc.toString())
    const { macros, macrosKey } = mergeMacros(parse)
    const touchedSig = touchedSignature(state, parse, false)
    return { parse, macros, macrosKey, preambleOpen: false, touchedSig, ...build(state, parse, macros, macrosKey, false, imageSource, openIncludeHandler) }
  },
  update(value, tr) {
    let { parse, macros, macrosKey, preambleOpen } = value
    const toggled = tr.effects.find((e) => e.is(togglePreamble))
    const macrosRefreshed = tr.effects.some((e) => e.is(refreshVisualMacros))
    if (toggled) preambleOpen = toggled.value
    if (tr.docChanged) {
      parse = parseVisual(tr.state.doc.toString())
      const merged = mergeMacros(parse)
      macros = merged.macros
      macrosKey = merged.macrosKey
    } else if (macrosRefreshed) {
      const merged = mergeMacros(parse)
      macros = merged.macros
      macrosKey = merged.macrosKey
    }
    if (!tr.docChanged && !tr.selection && !toggled && !macrosRefreshed) return value
    const nextSig = touchedSignature(tr.state, parse, preambleOpen)
    if (!tr.docChanged && !toggled && !macrosRefreshed && nextSig === value.touchedSig) return value
    return {
      parse,
      macros,
      macrosKey,
      preambleOpen,
      touchedSig: nextSig,
      ...build(tr.state, parse, macros, macrosKey, preambleOpen, imageSource, openIncludeHandler)
    }
  },
  provide: (f) => [EditorView.decorations.from(f, (v) => v.decorations), EditorView.atomicRanges.of((view) => view.state.field(f).atomic)]
})

/** Whether the preamble currently shows as a single line. */
export function preambleFolded(state: EditorState): boolean {
  const value = state.field(visualField, false)
  return Boolean(value?.parse.preamble) && !value!.preambleOpen && !selectionInPreamble(state, value!.parse)
}

/** Opens or closes the preamble. Closing takes the cursor out of it, or it would stay open. */
export function toggleFold(view: EditorView): void {
  const { parse } = view.state.field(visualField)
  const open = !preambleFolded(view.state)
  view.dispatch({
    effects: togglePreamble.of(!open),
    selection: open && selectionInPreamble(view.state, parse) ? { anchor: quietStart(view.state, parse) } : undefined
  })
}

/** Where the cursor goes when a document opens in the visual editor, or null to leave it. */
export function initialCursor(state: EditorState): number | null {
  const parse = state.field(visualField, false)?.parse
  const { empty, head } = state.selection.main
  return parse?.preamble && empty && head === 0 ? quietStart(state, parse) : null
}

function deleting(forward: boolean, unit: DeleteUnit, fallback: Command, limit?: (view: EditorView) => number): Command {
  return (view) => {
    const { state } = view
    if (state.readOnly) return false
    const plan = planDelete(state, state.field(visualField).parse, forward, unit, limit?.(view))
    if (plan === null) return fallback(view)
    if (plan !== 'nothing') view.dispatch(plan)
    return true
  }
}

const boundary = (forward: boolean) => (view: EditorView) => view.moveToLineBoundary(view.state.selection.main, forward).head

function enter(view: EditorView): boolean {
  const { state } = view
  const plan = state.readOnly ? null : planEnter(state, state.field(visualField).parse)
  if (plan === null) return false
  if (plan !== 'nothing') view.dispatch(plan)
  return true
}

export const visualKeymap: readonly KeyBinding[] = [
  { key: 'Enter', run: enter },
  { key: 'Backspace', run: deleting(false, 'char', deleteCharBackward), shift: deleting(false, 'char', deleteCharBackward) },
  { key: 'Delete', run: deleting(true, 'char', deleteCharForward) },
  { key: 'Mod-Backspace', mac: 'Alt-Backspace', run: deleting(false, 'word', deleteGroupBackward) },
  { key: 'Mod-Delete', mac: 'Alt-Delete', run: deleting(true, 'word', deleteGroupForward) },
  { mac: 'Mod-Backspace', run: deleting(false, 'line', deleteLineBoundaryBackward, boundary(false)) },
  { mac: 'Mod-Delete', run: deleting(true, 'line', deleteLineBoundaryForward, boundary(true)) },
  { mac: 'Ctrl-h', run: deleting(false, 'char', deleteCharBackward) },
  { mac: 'Ctrl-d', run: deleting(true, 'char', deleteCharForward) },
  { mac: 'Ctrl-Alt-h', run: deleting(false, 'word', deleteGroupBackward) },
  { mac: 'Ctrl-k', run: deleting(true, 'line', deleteToLineEnd) }
]

/**
 * Guards edits that do not come from the commands above: nothing the user cannot see is
 * deleted, and typing over or cutting a selection never leaves half a command behind.
 */
function guard(tr: Transaction): Transaction | TransactionSpec | readonly TransactionSpec[] {
  const state = tr.startState
  const value = state.field(visualField, false)
  if (!value) return tr
  const { parse } = value
  if (!tr.docChanged) {
    // Moving to the top of the document means the top of the page, not of the folded preamble.
    if (!tr.isUserEvent('select') || !tr.selection?.main.empty || tr.selection.main.head !== 0 || !preambleFolded(state) || tr.selection.ranges.length > 1) return tr
    return [tr, { selection: EditorSelection.cursor(bodyStart(state, parse)), sequential: true }]
  }
  if (parse.preamble && preambleFolded(state) && (tr.isUserEvent('delete') || tr.isUserEvent('move'))) {
    let hits = false
    tr.changes.iterChangedRanges((from) => void (hits ||= from < parse.preamble!.to))
    if (hits) return { selection: EditorSelection.cursor(bodyStart(state, parse)), scrollIntoView: true }
  }
  const sel = state.selection
  if (sel.ranges.length > 1 || sel.main.empty || tr.isUserEvent('input.type.compose')) return tr
  if (!(tr.isUserEvent('delete.cut') || tr.isUserEvent('input.type') || tr.isUserEvent('input.paste'))) return tr
  const { from, to } = sel.main
  const edits: { from: number; to: number; insert: Text }[] = []
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, insert) => void edits.push({ from: fromA, to: toA, insert }))
  if (edits.length !== 1 || edits[0].from !== from || edits[0].to !== to) return tr
  const spans = cleanDeletion(state, parse, from, to, sel.main)
  if (!spans.length || (spans.length === 1 && spans[0].from === from && spans[0].to === to)) return tr
  const insert = edits[0].insert
  return {
    changes: spans.map((s, i) => ({ from: s.from, to: s.to, insert: i === 0 ? insert : undefined })),
    selection: EditorSelection.cursor(spans[0].from + insert.length),
    scrollIntoView: true,
    userEvent: tr.isUserEvent('delete') ? 'delete.cut' : tr.isUserEvent('input.paste') ? 'input.paste' : 'input.type'
  }
}

/** The visual editor extension. `images` loads pictures; `getProjectMacros` supplies thesis preamble macros; `onOpenInclude` opens `\input`/`\include` targets. */
export function visualEditor(
  images: ImageSource,
  getProjectMacros?: () => Record<string, string>,
  onOpenInclude?: (target: string) => void
): Extension {
  imageSource = images
  if (getProjectMacros) projectMacrosGetter = getProjectMacros
  openIncludeHandler = onOpenInclude
  return [visualField, Prec.high(keymap.of(visualKeymap)), EditorState.transactionFilter.of(guard), EditorView.editorAttributes.of({ class: 'cm-visual' })]
}
