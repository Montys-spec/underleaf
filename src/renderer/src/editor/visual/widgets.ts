import { EditorView, WidgetType } from '@codemirror/view'
import { cssLength, type TableRow } from '@shared/visualParse'
import { escapeHtml, type RenderContext, renderInline, renderMath } from './render'

/** Where to place the cursor when a rendered widget is clicked. */
function placeCursorOnClick(dom: HTMLElement, view: EditorView, pos: () => number): void {
  dom.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return
    e.preventDefault()
    view.dispatch({ selection: { anchor: pos() } })
    view.focus()
  })
}

/** Base class: clicking a rendered element puts the cursor into its source, revealing it. */
abstract class RevealWidget extends WidgetType {
  constructor(protected readonly revealAt: number) {
    super()
  }

  protected attach(dom: HTMLElement, view: EditorView): HTMLElement {
    // Positions shift as the document changes; ask the view where this widget is now.
    placeCursorOnClick(dom, view, () => {
      try {
        // A block starts with the line's indentation, which is not part of the source it stands for.
        const from = view.posAtDOM(dom)
        const indent = /^[ \t]*/.exec(view.state.sliceDoc(from, view.state.doc.lineAt(from).to))![0].length
        return from + indent + this.offsetInside()
      } catch {
        return this.revealAt
      }
    })
    return dom
  }

  /** Characters into the source to place the cursor (inside the construct, not before it). */
  protected offsetInside(): number {
    return 1
  }

  ignoreEvent(): boolean {
    return true
  }
}

export class MathWidget extends RevealWidget {
  constructor(
    readonly tex: string,
    readonly display: boolean,
    readonly ctx: RenderContext,
    revealAt: number,
    readonly preview = false
  ) {
    super(revealAt)
  }

  eq(other: MathWidget): boolean {
    return other.tex === this.tex && other.display === this.display && other.preview === this.preview && other.ctx.key === this.ctx.key
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement(this.display ? 'div' : 'span')
    el.className = this.preview ? 'cm-v-math-preview' : this.display ? 'cm-v-math-display' : 'cm-v-math-inline'
    el.innerHTML = renderMath(this.tex, this.display, this.ctx.macros, this.ctx.key)
    return this.preview ? el : this.attach(el, view)
  }

  protected offsetInside(): number {
    return this.display ? 2 : 1
  }
}

export type ChipKind = 'ref' | 'cite' | 'label'

export class ChipWidget extends RevealWidget {
  constructor(
    readonly kind: ChipKind,
    readonly text: string,
    revealAt: number
  ) {
    super(revealAt)
  }

  eq(other: ChipWidget): boolean {
    return other.kind === this.kind && other.text === this.text
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement('span')
    el.className = `cm-v-chip cm-v-${this.kind}`
    el.textContent = this.text
    el.title = this.kind === 'label' ? 'Label' : this.kind === 'ref' ? 'Cross-reference' : 'Citation'
    return this.attach(el, view)
  }
}

export class TextWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly className = 'cm-v-symbol'
  ) {
    super()
  }

  eq(other: TextWidget): boolean {
    return other.text === this.text && other.className === this.className
  }

  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = this.className
    el.textContent = this.text
    return el
  }
}

export class BulletWidget extends WidgetType {
  constructor(
    readonly html: string,
    readonly custom: boolean,
    readonly term = false
  ) {
    super()
  }

  eq(other: BulletWidget): boolean {
    return other.html === this.html && other.custom === this.custom && other.term === this.term
  }

  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = `cm-v-bullet${this.custom ? ' custom' : ''}${this.term ? ' term' : ''}`
    el.innerHTML = this.html
    return el
  }
}

/** A line break in the middle of a source line: Street 1 \\ 8000 Zürich. */
export class BreakWidget extends WidgetType {
  eq(): boolean {
    return true
  }

  toDOM(): HTMLElement {
    return document.createElement('br')
  }
}

/** Horizontal space: \hspace{1cm}. */
export class SpaceWidget extends WidgetType {
  constructor(readonly width: string) {
    super()
  }

  eq(other: SpaceWidget): boolean {
    return other.width === this.width
  }

  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = 'cm-v-space'
    el.style.width = this.width
    return el
  }
}

export interface ImageSource {
  /** Resolves a path as written in \includegraphics to a project file and loads it. */
  load(path: string): Promise<string | null>
}

function imageElement(path: string, options: string, images: ImageSource): HTMLElement {
  const box = document.createElement('div')
  box.className = 'cm-v-image'
  const width = /width\s*=\s*([\d.]+)\s*\\(?:line|text|column)width/.exec(options)?.[1]
  const img = document.createElement('img')
  img.alt = path
  img.style.maxWidth = width ? `${Math.min(100, Number(width) * 100)}%` : '100%'
  box.appendChild(img)
  images.load(path).then(
    (url) => {
      if (url) img.src = url
      else box.replaceChildren(missing(path))
    },
    () => box.replaceChildren(missing(path))
  )
  return box
}

function missing(path: string): HTMLElement {
  const el = document.createElement('div')
  el.className = 'cm-v-image-missing'
  el.textContent = `Image not found: ${path}`
  return el
}

export class ImageWidget extends RevealWidget {
  constructor(
    readonly path: string,
    readonly options: string,
    readonly images: ImageSource,
    revealAt: number
  ) {
    super(revealAt)
  }

  eq(other: ImageWidget): boolean {
    return other.path === this.path && other.options === this.options
  }

  toDOM(view: EditorView): HTMLElement {
    return this.attach(imageElement(this.path, this.options, this.images), view)
  }
}

export interface TableSpec {
  rows: TableRow[]
  colAligns?: ('left' | 'center' | 'right')[]
  hasRules?: boolean
  /** The width given to tabular* or tabularx. */
  width?: string
}

function tableElement(
  ctx: RenderContext,
  { rows, colAligns, hasRules, width }: TableSpec
): HTMLElement {
  const table = document.createElement('table')
  table.className = `cm-v-table${hasRules ? ' ruled' : ' borderless'}`
  const css = width ? cssLength(width) : null
  if (css) table.style.width = css
  const body = document.createElement('tbody')
  for (const row of rows) {
    if (row.cells.length === 0) {
      // A rule after the last row: draw it as that row's bottom border.
      body.lastElementChild?.classList.add('rule-below')
      continue
    }
    const tr = document.createElement('tr')
    if (row.ruleAbove) tr.className = 'rule-above'
    let colIdx = 0
    for (const cell of row.cells) {
      const td = document.createElement('td')
      if (cell.span > 1) td.colSpan = cell.span
      const align = cell.align ?? colAligns?.[colIdx]
      if (align) td.style.textAlign = align
      td.innerHTML = renderInline(cell.tex, ctx)
      tr.appendChild(td)
      colIdx += cell.span
    }
    body.appendChild(tr)
  }
  table.appendChild(body)
  return table
}

export class TableWidget extends RevealWidget {
  constructor(
    readonly spec: TableSpec,
    readonly ctx: RenderContext,
    revealAt: number
  ) {
    super(revealAt)
  }

  eq(other: TableWidget): boolean {
    return (
      other.ctx.key === this.ctx.key && JSON.stringify(other.spec) === JSON.stringify(this.spec)
    )
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = `cm-v-table-wrap${this.spec.hasRules ? ' ruled' : ' borderless'}`
    wrap.appendChild(tableElement(this.ctx, this.spec))
    return this.attach(wrap, view)
  }

  protected offsetInside(): number {
    return 7
  }
}

function drawingElement(name: string): HTMLElement {
  const el = document.createElement('div')
  el.className = 'cm-v-image-missing'
  el.textContent = `Drawing (${name}), shown in the PDF`
  return el
}

/** Stands for TikZ code, which only LaTeX can draw. */
export class DrawingWidget extends RevealWidget {
  constructor(
    readonly name: string,
    revealAt: number
  ) {
    super(revealAt)
  }

  eq(other: DrawingWidget): boolean {
    return other.name === this.name
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement('div')
    el.className = 'cm-v-drawing'
    el.appendChild(drawingElement(this.name))
    return this.attach(el, view)
  }
}

export interface FloatContent {
  kind: 'figure' | 'table'
  graphics: { path: string; options: string }[]
  tables: TableSpec[]
  drawings: string[]
  /** Other text in the environment, such as a source or a note, above and below the picture. */
  above: string
  below: string
  caption: string | null
  label: string | null
}

/** A rendered figure or table environment: images or tables with their caption. */
export class FloatWidget extends RevealWidget {
  constructor(
    readonly content: FloatContent,
    readonly ctx: RenderContext,
    readonly images: ImageSource,
    revealAt: number
  ) {
    super(revealAt)
  }

  eq(other: FloatWidget): boolean {
    return other.ctx.key === this.ctx.key && JSON.stringify(other.content) === JSON.stringify(this.content)
  }

  toDOM(view: EditorView): HTMLElement {
    const fig = document.createElement('figure')
    fig.className = `cm-v-float cm-v-float-${this.content.kind}`
    const caption = () => {
      if (this.content.caption === null && !this.content.label) return null
      const cap = document.createElement('figcaption')
      const name = this.content.kind === 'figure' ? 'Figure' : 'Table'
      cap.innerHTML = `<b>${name}:</b> ${this.content.caption !== null ? renderInline(this.content.caption, this.ctx) : ''}`
      if (this.content.label) cap.innerHTML += ` <span class="cm-v-chip cm-v-label">${escapeHtml(this.content.label)}</span>`
      return cap
    }
    // Table captions conventionally sit above the table.
    const cap = caption()
    if (cap && this.content.kind === 'table') fig.appendChild(cap)
    const media = document.createElement('div')
    media.className = 'cm-v-float-media'
    const note = (html: string) => {
      if (!html) return
      const el = document.createElement('div')
      el.className = 'cm-v-float-note'
      el.innerHTML = html
      fig.appendChild(el)
    }
    note(this.content.above)
    for (const g of this.content.graphics) media.appendChild(imageElement(g.path, g.options, this.images))
    for (const t of this.content.tables) media.appendChild(tableElement(this.ctx, t))
    for (const name of this.content.drawings) media.appendChild(drawingElement(name))
    if (media.childNodes.length) fig.appendChild(media)
    note(this.content.below)
    if (cap && this.content.kind === 'figure') fig.appendChild(cap)
    return this.attach(fig, view)
  }

  protected offsetInside(): number {
    return 8
  }
}

export class TitleWidget extends RevealWidget {
  constructor(
    readonly title: string | undefined,
    readonly author: string | undefined,
    readonly date: string | undefined,
    readonly ctx: RenderContext,
    revealAt: number
  ) {
    super(revealAt)
  }

  eq(other: TitleWidget): boolean {
    return other.title === this.title && other.author === this.author && other.date === this.date && other.ctx.key === this.ctx.key
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement('div')
    el.className = 'cm-v-titleblock'
    const line = (cls: string, tex: string | undefined, fallback?: string) => {
      if (tex === undefined && fallback === undefined) return
      const d = document.createElement('div')
      d.className = cls
      d.innerHTML = tex !== undefined ? renderInline(tex, this.ctx) : fallback!
      el.appendChild(d)
    }
    line('cm-v-title', this.title, '<span class="cm-v-dim">No \\title set</span>')
    line('cm-v-author', this.author)
    // LaTeX prints today's date unless \date is given.
    line('cm-v-date', this.date ?? '\\today')
    return this.attach(el, view)
  }
}

export class EnvWidget extends RevealWidget {
  constructor(
    readonly name: string,
    readonly title: string | undefined,
    readonly ctx: RenderContext,
    revealAt: number
  ) {
    super(revealAt)
  }

  eq(other: EnvWidget): boolean {
    return other.name === this.name && other.title === this.title && other.ctx.key === this.ctx.key
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement('div')
    const base = this.name.replace(/\*$/, '')
    el.className = `cm-v-env-label cm-v-env-${base}`
    const label = base.charAt(0).toUpperCase() + base.slice(1)
    el.innerHTML = escapeHtml(label) + (this.title ? ` <span class="cm-v-env-title">(${renderInline(this.title, this.ctx)})</span>` : '')
    return this.attach(el, view)
  }

  protected offsetInside(): number {
    return 7
  }
}

/** The collapsed preamble at the top of a document. Clicking it toggles its visibility. */
export class PreambleWidget extends WidgetType {
  constructor(
    readonly lines: number,
    readonly open: boolean,
    readonly toggle: (view: EditorView) => void
  ) {
    super()
  }

  eq(other: PreambleWidget): boolean {
    return other.lines === this.lines && other.open === this.open
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement('div')
    el.className = `cm-v-preamble${this.open ? ' open' : ''}`
    el.textContent = this.open ? '▾ Hide preamble' : `▸ Preamble · ${this.lines} lines (packages, title, settings)`
    el.addEventListener('mousedown', (e) => {
      e.preventDefault()
      this.toggle(view)
    })
    return el
  }

  ignoreEvent(): boolean {
    return true
  }
}

/**
 * A LaTeX comment, drawn as a quiet note. Divider comments such as `% ---- Sender ----`
 * become a small label; clicking shows the source.
 */
export class CommentWidget extends RevealWidget {
  constructor(
    readonly text: string,
    readonly wholeLine: boolean,
    readonly banner: boolean,
    revealAt: number
  ) {
    super(revealAt)
  }

  eq(other: CommentWidget): boolean {
    return other.text === this.text && other.wholeLine === this.wholeLine && other.banner === this.banner
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement('span')
    // Strip the %s and the runs of dashes, equals signs or stars that frame section comments.
    const body = this.text.replace(/^%+/, '').trim()
    const label = body.replace(/^[-=*#~_]{3,}\s*/, '').replace(/\s*[-=*#~_]{3,}$/, '').trim()
    const divider = this.wholeLine && (this.banner || label !== body)
    el.className = `cm-v-comment${divider ? ' divider' : ''}${divider && !label ? ' rule' : ''}`
    el.textContent = divider ? label : body
    el.title = 'Comment (not printed)'
    return this.attach(el, view)
  }
}

/** A command of the document's own, drawn as what it prints. */
export class MacroWidget extends RevealWidget {
  constructor(
    readonly html: string,
    readonly wide: boolean,
    revealAt: number
  ) {
    super(revealAt)
  }

  eq(other: MacroWidget): boolean {
    return other.html === this.html && other.wide === this.wide
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement('span')
    el.className = `cm-v-macro${this.wide ? ' wide' : ''}`
    el.innerHTML = this.html
    return this.attach(el, view)
  }
}

const CONTENTS_TITLES: Record<string, string> = {
  tableofcontents: 'Table of contents',
  listoffigures: 'List of figures',
  listoftables: 'List of tables',
  printbibliography: 'Bibliography',
  bibliography: 'Bibliography',
  printglossary: 'Glossary',
  printglossaries: 'Glossaries',
  printindex: 'Index'
}

/** Stands for a list LaTeX writes itself: \tableofcontents, \printbibliography. */
export class ContentsWidget extends RevealWidget {
  constructor(
    readonly name: string,
    readonly detail: string | undefined,
    revealAt: number
  ) {
    super(revealAt)
  }

  eq(other: ContentsWidget): boolean {
    return other.name === this.name && other.detail === this.detail
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement('div')
    el.className = 'cm-v-contents'
    el.innerHTML = `<b>${CONTENTS_TITLES[this.name] ?? escapeHtml(this.name)}</b>${this.detail ? ` ${escapeHtml(this.detail)}` : ''}<span>made by LaTeX, shown in the PDF</span>`
    return this.attach(el, view)
  }
}

/** Text the letter class adds from the preamble: the sender's address and the signature. */
export class LetterWidget extends WidgetType {
  constructor(
    readonly html: string,
    readonly place: 'head' | 'signature'
  ) {
    super()
  }

  eq(other: LetterWidget): boolean {
    return other.html === this.html && other.place === this.place
  }

  toDOM(): HTMLElement {
    const el = document.createElement('div')
    el.className = `cm-v-letter-${this.place}`
    el.title = 'Set in the preamble'
    el.innerHTML = this.html
    return el
  }
}

/** Crisp horizontal rule for `\rule[...]{w}{h}` and `\hrule`. */
export class RuleWidget extends RevealWidget {
  constructor(
    readonly width: string | undefined,
    readonly alone: boolean,
    revealAt: number
  ) {
    super(revealAt)
  }

  eq(other: RuleWidget): boolean {
    return other.width === this.width && other.alone === this.alone
  }

  toDOM(view: EditorView): HTMLElement {
    // A rule on its own line gets room to click; one next to text sits on the baseline.
    const wrap = document.createElement(this.alone ? 'div' : 'span')
    if (this.alone) wrap.className = 'cm-v-rule-wrap'
    const rule = document.createElement('span')
    rule.className = 'cm-v-rule'
    rule.style.width = (this.width && cssLength(this.width)) || '100%'
    wrap.appendChild(rule)
    return this.attach(wrap, view)
  }
}

/** Quiet editorial framing for `\begin{titlepage}` / `\end{titlepage}` without thick blockquote bars. */
export class TitlepageDividerWidget extends RevealWidget {
  constructor(
    readonly edge: 'start' | 'end',
    revealAt: number
  ) {
    super(revealAt)
  }

  eq(other: TitlepageDividerWidget): boolean {
    return other.edge === this.edge
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement('div')
    el.className = `cm-v-titlepage-edge cm-v-titlepage-${this.edge}`
    if (this.edge === 'start') {
      const tag = document.createElement('span')
      tag.textContent = 'Title page'
      el.appendChild(tag)
    }
    return this.attach(el, view)
  }
}

/** Clickable inline card for `\input{...}`, `\include{...}`, and `\subfile{...}`. */
export class IncludeWidget extends RevealWidget {
  constructor(
    readonly command: 'input' | 'include' | 'subfile',
    readonly target: string,
    readonly onOpen: ((target: string) => void) | undefined,
    revealAt: number
  ) {
    super(revealAt)
  }

  eq(other: IncludeWidget): boolean {
    return other.command === this.command && other.target === this.target
  }

  toDOM(view: EditorView): HTMLElement {
    const card = document.createElement('div')
    card.className = 'cm-v-include'
    const displayPath = /\.[A-Za-z0-9]+$/.test(this.target) ? this.target : `${this.target}.tex`

    const openBtn = document.createElement('button')
    openBtn.type = 'button'
    openBtn.className = 'cm-v-include-open'
    openBtn.title = `Open ${displayPath}`
    openBtn.innerHTML = `<span class="cm-v-include-arrow">↗</span><span class="cm-v-include-path">${escapeHtml(displayPath)}</span>`
    openBtn.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      if (this.onOpen) this.onOpen(this.target)
    })

    const editBtn = document.createElement('button')
    editBtn.type = 'button'
    editBtn.className = 'cm-v-include-edit'
    editBtn.textContent = `\\${this.command}`
    editBtn.title = 'Edit LaTeX command'
    editBtn.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      try {
        view.dispatch({ selection: { anchor: view.posAtDOM(card) + 1 } })
      } catch {
        view.dispatch({ selection: { anchor: this.revealAt + 1 } })
      }
      view.focus()
    })

    card.appendChild(openBtn)
    card.appendChild(editBtn)
    return card
  }
}

export class PageBreakWidget extends RevealWidget {
  eq(): boolean {
    return true
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement('span')
    el.className = 'cm-v-pagebreak'
    el.textContent = 'Page break'
    return this.attach(el, view)
  }
}

export class FootnoteMarker extends WidgetType {
  eq(): boolean {
    return true
  }

  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = 'cm-v-footnote-mark'
    el.textContent = 'Footnote'
    return el
  }
}
