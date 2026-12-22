import { deleteCharBackward, deleteCharForward, deleteGroupBackward, deleteGroupForward, deleteLineBoundaryBackward, deleteLineBoundaryForward, deleteToLineEnd } from '@codemirror/commands'
import { EditorSelection, EditorState, type Extension, Prec, type Range, RangeSet, StateEffect, StateField, type Text, type Transaction, type TransactionSpec } from '@codemirror/state'
import { type Command, Decoration, type DecorationSet, EditorView, type KeyBinding, keymap, type WidgetType } from '@codemirror/view'
import { type Align, cssLength, parseVisual, roman, type VisualDoc, type VNode } from '@shared/visualParse'
import { firstFrom, nodesNear, regionAround, shiftParse, type Span } from './incremental'
import { bodyStart, cleanDeletion, type DeleteUnit, foldEnd, planDelete, planEnter, quietStart, mergeSpans, selectionInPreamble } from './edits'
import { escapeHtml, expand, macrosKeyFor, type RenderContext, renderInline, renderSnippet } from './render'
import {
  BreakWidget,
  BulletWidget,
  ChipWidget,
  CommentWidget,
  ContentsWidget,
  DrawingWidget,
  EnvWidget,
  type FloatContent,
  FloatWidget,
  FootnoteMarker,
  ImageWidget,
  type ImageSource,
  IncludeWidget,
  LetterWidget,
  MacroWidget,
  MathWidget,
  PageBreakWidget,
  PreambleWidget,
  RuleWidget,
  SpaceWidget,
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
  ctx: RenderContext
  preambleOpen: boolean
  touchedSig: string
  decorations: DecorationSet
  /** Right-aligned ends of lines (\hfill). They wrap all other marks, so they are a set of their own. */
  fills: DecorationSet
  atomic: RangeSet<Decoration>
}

const hidden = Decoration.replace({})
/** Environments that align their lines. */
const ALIGNED_ENVS: Record<string, Align | undefined> = { center: 'center', flushright: 'right', flushleft: 'left' }
const ENV_PLAIN = new Set(['document', 'center', 'flushleft', 'flushright', 'minipage', 'multicols', 'small', 'footnotesize', 'adjustbox', 'landscape', 'subfigure', 'spacing', 'column', 'columns', 'letter'])
const ENV_HEADINGS = new Set(['abstract'])

function isDecorativeComment(commentText: string): boolean {
  const body = commentText.replace(/^%+/, '').trim()
  return body.length >= 3 && /^[-=*#~_\s]+$/.test(body)
}

function bulletFor(node: Extract<VNode, { kind: 'item' }>, ctx: RenderContext): { html: string; custom: boolean } {
  const label = node.label ?? node.marker
  if (label !== undefined) return { html: renderInline(label, ctx), custom: node.label !== undefined }
  // LaTeX numbers nested enumerate levels 1., (a), i., A. and bullets itemize levels •, –, ∗, ·.
  const level = Math.min(node.level - 1, 3)
  if (node.list === 'enumerate') {
    const n = node.index
    return { html: [`${n}.`, `(${String.fromCharCode(96 + n)})`, `${roman(n)}.`, `${String.fromCharCode(64 + n)}.`][level], custom: false }
  }
  return { html: ['•', '–', '∗', '·'][level], custom: false }
}

/** Labels the letter class prints before enclosures and copies. */
const LETTER_LABELS: Record<string, [english: string, german: string]> = { encl: ['encl: ', 'Anlage(n): '], cc: ['cc: ', 'Verteiler: '] }

/**
 * What stands for a command the document defines: what it prints, when all of that can be
 * drawn, or else its name with its arguments. Null leaves the source in view.
 */
function macroHtml(node: Extract<VNode, { kind: 'macro' }>, ctx: RenderContext): string | null {
  const { marker } = node
  const source = expand(ctx.commands[node.name], node.args).trim()
  const { html, complete } = renderSnippet(marker === undefined ? source : source.replace(/\\item(?![A-Za-z])(?!\s*\[)/, () => `\\item[${marker}]`), ctx)
  if (complete && (html.replace(/<(?!table|span class="cm-v-rule")[^>]*>|&[a-z]+;|\s/g, '') !== '')) return html
  const args = node.args.map((a) => renderInline(a.trim(), ctx)).filter((a) => a !== '')
  return args.length ? `<span class="cm-v-tag">${escapeHtml(node.name)}</span>${args.join('<span class="cm-v-sep">·</span>')}` : null
}

/** True when [from, to) covers whole lines (ignoring surrounding whitespace), so it can be a block. */
function wholeLines(doc: Text, from: number, to: number): boolean {
  const a = doc.lineAt(from)
  const b = doc.lineAt(to)
  return doc.sliceString(a.from, from).trim() === '' && doc.sliceString(to, b.to).trim() === ''
}

/** Nodes drawn as blocks when they fill their lines, which hides the indentation around them too. */
const BLOCKS = new Set<VNode['kind']>(['rule', 'include', 'table', 'float', 'maketitle', 'drawing', 'contents'])

/** Where the cursor must be for a node to show its source: anywhere its widget would cover. */
function touchRange(doc: Text, node: VNode): { from: number; to: number } {
  if (!(BLOCKS.has(node.kind) || (node.kind === 'math' && node.display)) || !wholeLines(doc, node.from, node.to)) return node
  return { from: doc.lineAt(node.from).from, to: doc.lineAt(node.to).to }
}

/**
 * Computes a compact signature of which visual nodes (or their lines, for line-scoped nodes)
 * are currently touched by the selection. If unchanged across cursor moves, `build()` can be skipped.
 */
const indentOf = (text: string) => /^[ \t]*/.exec(text)![0].length

function touchedSignature(state: EditorState, parse: VisualDoc, preambleOpen: boolean): string {
  const doc = state.doc
  const sel = state.selection.ranges
  let sig = ''
  let skipUntil = 0
  if (parse.preamble) {
    const inPreamble = selectionInPreamble(state, parse)
    sig += inPreamble ? 'P1:' : 'P0:'
    if (!preambleOpen && !inPreamble) skipUntil = foldEnd(doc, parse.preamble.to)
  }
  for (const r of sel) {
    const first = doc.lineAt(r.from)
    const last = doc.lineAt(r.to)
    for (const i of nodesNear(parse, first.from, last.to)) {
      const n = parse.nodes[i]
      if (n.from < skipUntil) continue
      // Markers count from anywhere on the line they start on.
      const line = n.from >= first.from
      if (n.kind === 'begin' || n.kind === 'end' || n.kind === 'comment') sig += line ? `${i},` : ''
      else {
        if (line && (n.kind === 'layout' || n.kind === 'declare')) sig += `${i}L,`
        const { from, to } = touchRange(doc, n)
        if (r.from <= to && r.to >= from) sig += `${i},`
      }
    }
    const line = r.head === r.from ? first : last
    if (r.head < line.from + indentOf(line.text)) sig += `I${line.number}`
  }
  return sig
}

function build(
  state: EditorState,
  parse: VisualDoc,
  ctx: RenderContext,
  preambleOpen: boolean,
  images: ImageSource,
  onOpenInclude?: (target: string) => void,
  region?: Span
): Pick<VisualState, 'decorations' | 'fills' | 'atomic'> {
  const doc = state.doc
  const text = (from: number, to: number) => doc.sliceString(from, to)
  const ranges: Range<Decoration>[] = []
  const atomic: Range<Decoration>[] = []
  const fills: Range<Decoration>[] = []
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

  // Blocks of code in view keep the code editor's font and colours.
  const sourceLines = new Set<number>()
  const sourceBlock = (from: number, to: number) => {
    for (let l = doc.lineAt(from).number, last = doc.lineAt(to).number; l <= last; l++) {
      if (sourceLines.has(l)) continue
      sourceLines.add(l)
      ranges.push(Decoration.line({ class: 'cm-v-source-line' }).range(doc.line(l).from))
    }
  }
  const markup = (from: number, to: number) => {
    if (to > from) ranges.push(Decoration.mark({ class: 'cm-v-src' }).range(from, to))
  }

  // The preamble collapses into one line until opened (or until the cursor goes into it).
  let skipUntil = 0
  if (region) skipUntil = region.from
  else if (parse.preamble) {
    const { from, to } = parse.preamble
    const lastLine = doc.lineAt(to)
    if (!preambleOpen && !selectionInPreamble(state, parse)) {
      const end = foldEnd(doc, to)
      replace(from, end, Decoration.replace({ widget: new PreambleWidget(lastLine.number, false, toggleFold), block: end === lastLine.to }))
      skipUntil = end
    } else {
      ranges.push(Decoration.widget({ widget: new PreambleWidget(lastLine.number, true, toggleFold), block: true, side: -1 }).range(0))
      for (let l = 1; l <= lastLine.number; l++) ranges.push(Decoration.line({ class: 'cm-v-preamble-line' }).range(doc.line(l).from))
    }
  }

  const bodyFrom = skipUntil || (parse.preamble?.to ?? 0)
  const bodyTo = region?.to ?? doc.length
  const within = <T extends Span>(spans: T[]) => (region ? spans.slice(firstFrom(spans, bodyFrom), firstFrom(spans, bodyTo + 1)) : spans)
  const nodes = within(parse.nodes)

  // Track pure decorative comment lines (`% ========`) so adjacent header comments render cleanly.
  const decorativeCommentLines = new Set<number>()
  for (const node of nodes) {
    if (node.from < skipUntil || node.kind !== 'comment') continue
    const line = doc.lineAt(node.from)
    if (text(line.from, node.from).trim() === '' && isDecorativeComment(node.text)) {
      decorativeCommentLines.add(line.number)
    }
  }

  // Lines holding only spacing commands (\vspace{10pt}, \par, \centering) shrink to a small gap.
  const quiet = new Map<number, VNode[]>()
  for (const node of nodes) {
    if (node.from < skipUntil || (node.kind !== 'layout' && node.kind !== 'declare' && node.kind !== 'comment')) continue
    const ln = doc.lineAt(node.from).number
    const arr = quiet.get(ln)
    if (arr) arr.push(node)
    else quiet.set(ln, [node])
  }
  const gapLines = new Set<number>()
  for (const [ln, onLine] of quiet) {
    const line = doc.line(ln)
    if (onLine.some((n) => n.kind === 'comment' || (n.kind === 'layout' && n.effect === 'pagebreak'))) continue
    let rest = line.text
    for (const n of [...onLine].sort((a, b) => b.from - a.from)) rest = rest.slice(0, n.from - line.from) + rest.slice(Math.min(n.to, line.to) - line.from)
    if (rest.trim() !== '' || touched(line.from, line.to)) continue
    gapLines.add(ln)
    lineClass(line.from, 'cm-v-gap')
  }

  // Track open environments for body styling, titlepage framing, and centering (\begin{center} / \centering).
  const envStack: { name: string; line: number; centered: boolean }[] = []
  const allEnvStack: { name: string; line: number; align?: { from: number; to: Align } }[] = []
  const aligned = new Map<number, Align>()
  const align = (from: number, to: number, value: Align) => {
    for (let l = Math.max(1, from); l <= Math.min(doc.lines, to); l++) aligned.set(l, value)
  }
  // Lines of a list item after its first one line up with its text.
  const items: { depth: number }[] = []
  let itemLine = 0
  const continueItem = (before: number) => {
    const depth = items[items.length - 1]?.depth
    if (depth) for (let l = itemLine + 1; l < before; l++) ranges.push(Decoration.line({ class: 'cm-v-li', attributes: { style: `--v-depth: ${depth}` } }).range(doc.line(l).from))
    itemLine = before
  }

  for (let idx = 0; idx < nodes.length; idx++) {
    const node = nodes[idx]
    if (node.from < skipUntil) continue
    const reach = touchRange(doc, node)
    const isTouched = touched(reach.from, reach.to)
    if (isTouched) {
      if ('contentFrom' in node) {
        markup(node.from, node.contentFrom)
        markup(node.contentTo, node.to)
      } else if (node.kind === 'table' || node.kind === 'drawing' || (node.kind === 'math' && node.display)) {
        if (wholeLines(doc, node.from, node.to)) sourceBlock(node.from, node.to)
      } else if (node.kind !== 'float' && node.kind !== 'math' && node.kind !== 'comment' && node.kind !== 'begin' && node.kind !== 'end') markup(node.from, node.to)
    }

    switch (node.kind) {
      case 'section': {
        lineClass(node.from, `cm-v-h cm-v-h${node.level}${node.rule || (node.level === 2 && parse.sectionRule) ? ' cm-v-h-rule' : ''}`)
        if (node.color && node.contentTo > node.contentFrom) ranges.push(Decoration.mark({ class: 'cm-v-color', attributes: { style: `--tex-color: ${node.color}` } }).range(node.contentFrom, node.contentTo))
        if (!isTouched) {
          replace(node.from, node.contentFrom)
          replace(node.contentTo, node.to)
        }
        break
      }
      case 'format': {
        if (node.contentTo > node.contentFrom) ranges.push(Decoration.mark({ class: `cm-v-${node.style}` }).range(node.contentFrom, node.contentTo))
        // An empty \textbf{} stays in view as source; hidden, nobody would ever find it.
        if (!isTouched && text(node.contentFrom, node.contentTo).trim() !== '') {
          replace(node.from, node.contentFrom)
          replace(node.contentTo, node.to)
        }
        break
      }
      case 'color': {
        if (node.contentTo > node.contentFrom) ranges.push(Decoration.mark({ class: 'cm-v-color', attributes: { style: `--tex-color: ${node.color}` } }).range(node.contentFrom, node.contentTo))
        if (!isTouched && text(node.contentFrom, node.contentTo).trim() !== '') {
          replace(node.from, node.contentFrom)
          replace(node.contentTo, node.to)
        }
        break
      }
      case 'declare': {
        const style = [node.scale !== undefined && `font-size: ${node.scale.toFixed(2)}em`, node.color && `--tex-color: ${node.color}`].filter(Boolean).join('; ')
        const cls = node.style ? `cm-v-${node.style}` : node.color ? 'cm-v-color' : ''
        if (node.scopeTo > node.to) ranges.push(Decoration.mark({ class: cls, attributes: style ? { style } : undefined }).range(node.to, node.scopeTo))
        if (!isTouched || gapLines.has(doc.lineAt(node.from).number)) replace(node.from, node.to)
        break
      }
      case 'macro': {
        const html = isTouched ? null : macroHtml(node, ctx)
        if (html !== null) replace(node.from, node.to, Decoration.replace({ widget: new MacroWidget(html, /cm-v-fill|<br>|<table|cm-v-rule/.test(html), node.from) }))
        else if (!isTouched) markup(node.from, node.to)
        break
      }
      case 'contents':
        if (!isTouched) block(node.from, node.to, new ContentsWidget(node.name, node.detail, node.from))
        break
      case 'letter': {
        const label = LETTER_LABELS[node.part]?.[ctx.locale.startsWith('de') ? 1 : 0]
        if (node.part !== 'to') lineClass(node.from, `cm-v-letter cm-v-letter-${node.part}`)
        if (!isTouched) {
          replace(node.from, node.contentFrom, label ? Decoration.replace({ widget: new TextWidget(label) }) : hidden)
          replace(node.contentTo, node.to)
        }
        const signature = node.part === 'closing' ? parse.letter?.signature || parse.letter?.name : undefined
        if (signature) ranges.push(Decoration.widget({ widget: new LetterWidget(renderInline(signature, ctx), 'signature'), block: true, side: 1 }).range(doc.lineAt(node.to).to))
        break
      }
      case 'verb': {
        if (node.contentTo > node.contentFrom) ranges.push(Decoration.mark({ class: 'cm-v-mono' }).range(node.contentFrom, node.contentTo))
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
        // Rules without width or height are struts: they only make room.
        if (isTouched) break
        if ((node.width && cssLength(node.width) === 0) || (node.height && cssLength(node.height) === 0)) replace(node.from, node.to)
        else block(node.from, node.to, new RuleWidget(node.width, wholeLines(doc, node.from, node.to), node.from))
        break
      case 'drawing':
        if (!isTouched) block(node.from, node.to, new DrawingWidget(node.name, node.from))
        break
      case 'include':
        if (!isTouched) block(node.from, node.to, new IncludeWidget(node.command, node.target, onOpenInclude, node.from))
        break
      case 'math': {
        if (!isTouched) {
          const widget = new MathWidget(node.tex, node.display, ctx, node.from)
          if (node.display) block(node.from, node.to, widget)
          else replace(node.from, node.to, Decoration.replace({ widget }))
          skipUntil = Math.max(skipUntil, node.to)
        } else {
          ranges.push(Decoration.mark({ class: 'cm-v-math-source' }).range(node.from, node.to))
          if (node.display) {
            // While editing display math, show the rendered result underneath.
            const end = doc.lineAt(node.to).to
            ranges.push(Decoration.widget({ widget: new MathWidget(node.tex, true, ctx, node.from, true), block: true, side: 1 }).range(end))
          }
        }
        break
      }
      case 'graphic':
        if (!isTouched) replace(node.from, node.to, Decoration.replace({ widget: new ImageWidget(node.path, node.options, images, node.from) }))
        break
      case 'table':
        if (!isTouched) {
          block(node.from, node.to, new TableWidget({ rows: node.rows, colAligns: node.colAligns, hasRules: node.hasRules, width: node.width }, ctx, node.from))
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
        const drawings: string[] = []
        // What is left of the source once everything drawn below is taken out.
        let above = ''
        let below = ''
        let at = node.bodyFrom
        let whole = !parse.verbatim.some((v) => v.from >= node.bodyFrom && v.to <= node.bodyTo)
        for (let j = idx + 1; j < nodes.length && nodes[j].from <= node.bodyTo; j++) {
          const inner = nodes[j]
          if (inner.from < node.bodyFrom || inner.to > node.bodyTo) continue
          if (inner.from < at) continue
          const media = inner.kind === 'graphic' || inner.kind === 'table' || inner.kind === 'drawing'
          if (inner.kind === 'caption' && !caption) caption = inner
          else if (inner.kind === 'label' && !label) label = inner
          else if (inner.kind === 'graphic') graphics.push({ path: inner.path, options: inner.options })
          else if (inner.kind === 'table') tables.push({ rows: inner.rows, colAligns: inner.colAligns, hasRules: inner.hasRules, width: inner.width })
          else if (inner.kind === 'drawing') drawings.push(inner.name)
          else if (inner.kind === 'caption' || inner.kind === 'label') whole = false
          else if (inner.kind !== 'layout' && inner.kind !== 'comment' && inner.kind !== 'begin' && inner.kind !== 'end') continue
          below += text(at, inner.from)
          at = inner.to
          if (media) (above += below), (below = '')
        }
        const notes = [above, below + text(at, node.bodyTo)].map((tex) => renderSnippet(tex.replace(/\s+/g, ' ').trim(), ctx))
        const seen = notes.map((r) => (r.html.replace(/<[^>]*>|&nbsp;|\s/g, '') === '' ? '' : r.html))
        // Never fold away text this cannot draw: the environment then shows its parts in place.
        if (!whole || notes.some((r) => !r.complete)) break
        const content: FloatContent = {
          kind: node.name.startsWith('table') ? 'table' : 'figure',
          graphics,
          tables,
          drawings,
          above: seen[0],
          below: seen[1],
          caption: caption ? text(caption.contentFrom, caption.contentTo) : null,
          label: label?.name ?? null
        }
        block(node.from, node.to, new FloatWidget(content, ctx, images, node.from))
        skipUntil = Math.max(skipUntil, node.to)
        break
      }
      case 'item': {
        const bullet = bulletFor(node, ctx)
        continueItem(doc.lineAt(node.from).number)
        items[items.length - 1] = { depth: node.depth }
        lineClass(node.from, 'cm-v-li', `--v-depth: ${node.depth}`)
        if (!isTouched) replace(node.from, node.to, Decoration.replace({ widget: new BulletWidget(bullet.html, bullet.custom, node.list === 'description') }))
        break
      }
      case 'begin':
      case 'end': {
        const line = doc.lineAt(node.from)
        const onLine = touched(line.from, line.to)
        const isTitlepage = node.name === 'titlepage'
        if (node.list) {
          continueItem(line.number)
          if (node.kind === 'begin') items.push({ depth: 0 })
          else items.pop()
        }
        if (node.kind === 'begin' && node.name === 'letter' && parse.letter) {
          const head = [parse.letter.address, parse.date ?? '\\today'].filter((part) => part?.trim()).map((part) => `<div>${renderInline(part!, ctx)}</div>`)
          if (head.length) ranges.push(Decoration.widget({ widget: new LetterWidget(head.join(''), 'head'), block: true, side: -1 }).range(line.from))
        }
        if (node.kind === 'begin') {
          allEnvStack.push({ name: node.name, line: line.number, align: ALIGNED_ENVS[node.name] ? { from: line.number + 1, to: ALIGNED_ENVS[node.name]! } : undefined })
          if (!node.list && !ENV_PLAIN.has(node.name) && !isTitlepage) {
            envStack.push({ name: node.name, line: line.number, centered: false })
          }
        }
        if (node.kind === 'end') {
          if (allEnvStack.length && allEnvStack[allEnvStack.length - 1].name === node.name) {
            const openAll = allEnvStack.pop()!
            if (openAll.align) align(openAll.align.from, line.number - 1, openAll.align.to)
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
        // A marker without its partner stays in view: it is what stops the document from compiling.
        if (onLine || node.stray) {
          markup(node.from, node.to)
          break
        }
        const alone = wholeLines(doc, node.from, node.to)
        if (isTitlepage) {
          const widget = new TitlepageDividerWidget(node.kind === 'begin' ? 'start' : 'end', node.from)
          if (alone) replace(line.from, line.to, Decoration.replace({ widget, block: true }))
          else replace(node.from, node.to, Decoration.replace({ widget }))
        } else if (node.kind === 'begin' && !node.list && !ENV_PLAIN.has(node.name)) {
          const widget = new EnvWidget(node.name, node.title, ctx, node.from)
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
        const cls = [...node.styles.map((st) => `cm-v-${st}`), ...(node.color ? ['cm-v-color'] : [])].join(' ')
        const style = [node.scale !== undefined && `font-size: ${node.scale.toFixed(2)}em`, node.color && `--tex-color: ${node.color}`].filter(Boolean).join('; ')
        if (node.contentTo > node.contentFrom && (cls || style)) {
          ranges.push(Decoration.mark({ class: cls, attributes: style ? { style } : undefined }).range(node.contentFrom, node.contentTo))
        }
        if (node.align && text(doc.lineAt(node.from).from, node.from).trim() === '') align(doc.lineAt(node.from).number, doc.lineAt(node.to).number, node.align)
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
        if (node.effect?.startsWith('align-')) {
          const value = node.effect.slice(6) as Align
          const top = allEnvStack[allEnvStack.length - 1]
          if (!top) align(line.number, line.number, value)
          else if (!top.align) top.align = { from: line.number, to: value }
        }
        if (gapLines.has(line.number)) {
          replace(node.from, node.to)
          break
        }
        let widget: WidgetType | undefined
        if (node.effect === 'pagebreak') widget = new PageBreakWidget(node.from)
        else if (node.effect === 'break') widget = new BreakWidget()
        else if (node.effect === 'space') widget = new SpaceWidget(node.width!)
        else if (node.effect === 'fill') {
          // The last \hfill before a line break pushes what follows to the right margin.
          const after: Extract<VNode, { kind: 'layout' }>[] = []
          for (let j = idx + 1; j < nodes.length && nodes[j].from <= line.to; j++) {
            const n = nodes[j]
            if (n.kind === 'layout') after.push(n)
          }
          const stop = after.find((n) => n.effect === 'break' || n.effect === undefined)
          const end = stop?.from ?? line.to
          const from = node.to + /^\s*/.exec(text(node.to, end))![0].length
          if (after.some((n) => n.effect === 'fill' && n.from < end)) widget = new SpaceWidget('2em')
          else if (end > from) {
            fills.push(Decoration.mark({ class: 'cm-v-fill' }).range(from, end))
            lineClass(node.from, 'cm-v-row')
          }
        }
        if (!isTouched) replace(node.from, node.to, widget ? Decoration.replace({ widget }) : hidden)
        break
      }
      case 'maketitle':
        if (!isTouched) block(node.from, node.to, new TitleWidget(parse.title, parse.author, parse.date, ctx, node.from))
        break
    }
  }

  for (const v of within(parse.verbatim)) if (v.from >= bodyFrom) sourceBlock(v.from, v.to)
  for (const u of within(parse.unknown)) if (u.from >= bodyFrom) markup(u.from, u.to)
  // LaTeX ignores indentation, so the page does too, unless the cursor is in it.
  for (const s of within(parse.indents)) {
    if (s.from < bodyFrom || sel.some((r) => r.head >= s.from && r.head < s.to)) continue
    if (sourceLines.size && sourceLines.has(doc.lineAt(s.from).number)) continue
    replace(s.from, s.to)
  }

  for (const [ln, value] of aligned) ranges.push(Decoration.line({ class: `cm-v-${value}` }).range(doc.line(ln).from))

  return { decorations: Decoration.set(ranges, true), fills: Decoration.set(fills, true), atomic: RangeSet.of(atomic, true) }
}

let imageSource: ImageSource = { load: async () => null }
let projectMacrosGetter: () => Record<string, string> = () => ({})
let openIncludeHandler: ((target: string) => void) | undefined

const contextKeys = new Map<string, string>()
let contextCount = 0

/** A short name for a set of definitions: it is part of every cache key and widget comparison. */
function contextKey(definitions: string): string {
  let key = contextKeys.get(definitions)
  if (key === undefined) {
    if (contextKeys.size > 200) contextKeys.clear()
    contextKeys.set(definitions, (key = String(++contextCount)))
  }
  return key
}

function contextFor(parse: VisualDoc): RenderContext {
  const proj = projectMacrosGetter()
  const macros = Object.keys(proj).length ? { ...proj, ...parse.macros } : parse.macros
  const { commands, colors, locale } = parse
  return { macros, commands, colors, locale, key: contextKey(macrosKeyFor(macros) + JSON.stringify([commands, colors, locale])) }
}

/** Carries the drawing over an edit, unless the edit is at the edge of something drawn. */
function moveDrawing(value: VisualState, tr: Transaction): Pick<VisualState, 'decorations' | 'fills' | 'atomic'> | null {
  let clear = true
  tr.changes.iterChangedRanges((from, to) => {
    for (const set of [value.decorations, value.fills]) {
      set.between(from, to, (a, b, deco) => {
        // Lines and marks around the edit grow with it; anything else has to be drawn again.
        if (a === b ? a === from && !deco.spec.class : deco.spec.widget || deco === hidden || a >= from || b <= to) clear = false
      })
    }
  })
  return clear ? { decorations: value.decorations.map(tr.changes), fills: value.fills.map(tr.changes), atomic: value.atomic.map(tr.changes) } : null
}

/** Draws only the lines around the old and the new cursor again. */
function redrawAround(value: VisualState, tr: Transaction, touchedSig: string): VisualState | null {
  const { parse, ctx, preambleOpen } = value
  const { doc } = tr.state
  const start = parse.preamble ? doc.lineAt(parse.preamble.to).to + 1 : 0
  if (parse.preamble && foldEnd(doc, parse.preamble.to) !== start - 1) return null
  if (touchedSig.slice(0, 3) !== value.touchedSig.slice(0, 3) && parse.preamble) return null
  const regions: Span[] = []
  for (const { from, to } of [...tr.startState.selection.ranges, ...tr.state.selection.ranges]) {
    if (to < start) continue
    const region = regionAround(doc, parse, Math.max(from, start), to)
    if (region.from < start) return null
    regions.push(region)
  }
  let { decorations, fills, atomic } = value
  for (const { from, to } of mergeSpans(regions)) {
    if (to - from > doc.length / 2) return null
    const drawn = build(tr.state, parse, ctx, preambleOpen, imageSource, openIncludeHandler, { from, to })
    const swap = (old: DecorationSet, add: DecorationSet) => old.update({ filterFrom: from, filterTo: to, filter: (a, b) => a < from || b > to, add: rangesOf(add) })
    decorations = swap(decorations, drawn.decorations)
    fills = swap(fills, drawn.fills)
    atomic = swap(atomic, drawn.atomic)
  }
  return { parse, ctx, preambleOpen, touchedSig, decorations, fills, atomic }
}

function rangesOf(set: DecorationSet): Range<Decoration>[] {
  const out: Range<Decoration>[] = []
  for (const it = set.iter(); it.value; it.next()) out.push(it.value.range(it.from, it.to))
  return out
}

const visualField = StateField.define<VisualState>({
  create(state) {
    const parse = parseVisual(state.doc.toString())
    const ctx = contextFor(parse)
    const touchedSig = touchedSignature(state, parse, false)
    return { parse, ctx, preambleOpen: false, touchedSig, ...build(state, parse, ctx, false, imageSource, openIncludeHandler) }
  },
  update(value, tr) {
    let { parse, ctx, preambleOpen } = value
    const toggled = tr.effects.find((e) => e.is(togglePreamble))
    const macrosRefreshed = tr.effects.some((e) => e.is(refreshVisualMacros))
    if (toggled) preambleOpen = toggled.value
    const shifted = tr.docChanged && !toggled && !macrosRefreshed ? shiftParse(parse, tr.startState.doc, tr.changes) : null
    if (shifted) {
      const nextSig = touchedSignature(tr.state, shifted, preambleOpen)
      const drawn = nextSig === value.touchedSig ? moveDrawing(value, tr) : null
      if (drawn) return { ...value, ...drawn, parse: shifted }
    }
    if (tr.docChanged) {
      parse = shifted ?? parseVisual(tr.state.doc.toString())
      if (!shifted) ctx = contextFor(parse)
    } else if (macrosRefreshed) ctx = contextFor(parse)
    if (!tr.docChanged && !tr.selection && !toggled && !macrosRefreshed) return value
    const nextSig = touchedSignature(tr.state, parse, preambleOpen)
    if (!tr.docChanged && !toggled && !macrosRefreshed && nextSig === value.touchedSig) return value
    if (!tr.docChanged && !toggled && !macrosRefreshed) {
      const drawn = redrawAround(value, tr, nextSig)
      if (drawn) return drawn
    }
    return {
      parse,
      ctx,
      preambleOpen,
      touchedSig: nextSig,
      ...build(tr.state, parse, ctx, preambleOpen, imageSource, openIncludeHandler)
    }
  },
  provide: (f) => [EditorView.outerDecorations.from(f, (v) => v.fills), EditorView.decorations.from(f, (v) => v.decorations), EditorView.atomicRanges.of((view) => view.state.field(f).atomic)]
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
