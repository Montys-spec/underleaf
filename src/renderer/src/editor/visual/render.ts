import katex from 'katex'
import 'katex/dist/katex.min.css'
import { matchBracedLatexAccent, matchLatexAccent, matchLatexSpecialLetter } from '@shared/latexAccents'
import { clampSize, cssLength, DECLARATIONS, ESCAPES, type FormatStyle, groupEnd, parseVisual, readColor, SIZES, SYMBOLS, today, type UserCommand } from '@shared/visualParse'

const mathCache = new Map<string, string>()

/** Deterministic compact cache key for a macro dictionary, computed once per parse. */
export function macrosKeyFor(macros: Record<string, string>): string {
  const keys = Object.keys(macros)
  if (keys.length === 0) return ''
  keys.sort()
  let out = ''
  for (const k of keys) out += `${k}=${macros[k]}\x1f`
  return out
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

/** Renders TeX math to HTML with KaTeX; unknown commands show in red instead of failing. */
export function renderMath(tex: string, display: boolean, macros: Record<string, string>, macrosKey?: string): string {
  const mk = macrosKey ?? macrosKeyFor(macros)
  const key = `${display ? 'D' : 'I'}|${tex}|${mk}`
  let html = mathCache.get(key)
  if (html === undefined) {
    try {
      html = katex.renderToString(tex || '\\,', {
        displayMode: display,
        throwOnError: false,
        strict: 'ignore',
        trust: false,
        output: 'html',
        // KaTeX mutates the macros object when \def is used, so give it a copy.
        macros: { ...macros }
      })
    } catch (err) {
      html = `<span class="cm-v-math-error" title="${escapeHtml(String((err as Error).message))}">${escapeHtml(tex)}</span>`
    }
    if (mathCache.size > 2000) mathCache.clear()
    mathCache.set(key, html)
  }
  return html
}

/** What rendering a snippet needs to know about its document. */
export interface RenderContext {
  /** Math macros, for KaTeX. */
  macros: Record<string, string>
  /** Commands and colours the document defines. */
  commands: Record<string, UserCommand>
  colors: Record<string, string>
  locale: string
  /** Changes whenever anything in the context does. */
  key: string
}

const INLINE_TAGS: Record<string, [string, string]> = {
  textbf: ['<b>', '</b>'],
  textit: ['<i>', '</i>'],
  textsl: ['<i>', '</i>'],
  emph: ['<em>', '</em>'],
  underline: ['<u>', '</u>'],
  uline: ['<u>', '</u>'],
  sout: ['<s>', '</s>'],
  texttt: ['<code>', '</code>'],
  textsc: ['<span style="font-variant:small-caps">', '</span>'],
  textsf: ['<span style="font-family:var(--visual-sans)">', '</span>'],
  textsuperscript: ['<sup>', '</sup>'],
  textsubscript: ['<sub>', '</sub>'],
  MakeUppercase: ['<span style="text-transform:uppercase">', '</span>'],
  uppercase: ['<span style="text-transform:uppercase">', '</span>'],
  footnote: ['<span class="cm-v-footnote"> (', ')</span>'],
  thanks: ['<span class="cm-v-footnote"> (', ')</span>'],
  enquote: ['“', '”']
}

/** Commands that print one of their arguments: which one, counted from 1. */
const TEXT_ARGUMENT: Record<string, number> = {
  colorbox: 2, fcolorbox: 3, parbox: 2, raisebox: 2, multirow: 3, resizebox: 3, scalebox: 2, rotatebox: 2,
  makebox: 1, framebox: 1, fbox: 1, mbox: 1, hbox: 1, textrm: 1, textnormal: 1, textmd: 1, textup: 1, shortstack: 1,
  caption: 1, hyperref: 1, texorpdfstring: 1, adjustbox: 2, makecell: 1
}

/** Commands that print nothing, with their number of arguments. */
const SILENT: Record<string, number> = {
  label: 1, index: 1, vspace: 1, phantom: 1, hphantom: 1, vphantom: 1, cellcolor: 1, rowcolor: 1, columncolor: 1, setlength: 2, addtolength: 2,
  strut: 0, noindent: 0, centering: 0, raggedright: 0, raggedleft: 0, hline: 0, arraybackslash: 0, relax: 0, null: 0, leavevmode: 0,
  smallskip: 0, medskip: 0, bigskip: 0, selectfont: 0, protect: 0, vfill: 0, maketitle: 0, nolinebreak: 0, nopagebreak: 0
}

const DECLARATION_STYLE: Record<FormatStyle, string> = {
  bold: 'font-weight:700',
  italic: 'font-style:italic',
  emph: 'font-style:italic',
  underline: 'text-decoration:underline',
  mono: 'font-family:var(--mono)',
  smallcaps: 'font-variant:small-caps',
  sans: 'font-family:var(--visual-sans)',
  strike: 'text-decoration:line-through',
  super: 'vertical-align:super;font-size:0.75em',
  sub: 'vertical-align:sub;font-size:0.75em',
  upper: 'text-transform:uppercase',
  plain: ''
}

const REFERENCE = /^(?:ref|eqref|cref|Cref|autoref|pageref|nameref|vref)$/
const CITATION = /^(?:no|full|foot|text|paren|auto)?cite[a-z]*$/i

export interface Rendered {
  html: string
  /** False when part of the snippet could only be shown as source. */
  complete: boolean
}

const snippets = new Map<string, Rendered>()
/** How many of the document's own commands one snippet may still expand; they can call each other. */
let budget = 0

/** Replaces #1, #2... in a command's definition by its arguments. */
export function expand(command: UserCommand, args: string[]): string {
  return command.body.replace(/(\\[A-Za-z]+)?#(\d)/g, (_, before = '', d: string) => {
    const arg = args[Number(d) - 1] ?? ''
    // \small#1 stays a command of its own.
    return before + (before && /^[A-Za-z]/.test(arg) ? ' ' : '') + arg
  })
}

/** Turns a short piece of LaTeX (a caption, a table cell, a title) into HTML. */
export function renderInline(tex: string, ctx: RenderContext): string {
  return renderSnippet(tex, ctx).html
}

/**
 * Renders a snippet and says whether all of it was understood. Formatting becomes tags and
 * math is rendered; a command this does not know stays readable as source, never dropped.
 */
export function renderSnippet(tex: string, ctx: RenderContext): Rendered {
  const key = `${ctx.key}\0${tex}`
  let done = snippets.get(key)
  if (!done) {
    budget = 100
    done = render(tex, ctx, 0)
    if (snippets.size > 1000) snippets.clear()
    snippets.set(key, done)
  }
  return done
}

function render(tex: string, ctx: RenderContext, depth: number): Rendered {
  let out = ''
  let complete = true
  let i = 0
  const n = tex.length
  // Declarations (\bfseries, \hfill) apply to the rest of the group, so their tags close at its end.
  const open: { tag: string; fill: boolean }[] = []
  const inner = (s: string): string => {
    if (depth > 12) {
      complete = false
      return raw(s)
    }
    const r = render(s, ctx, depth + 1)
    complete &&= r.complete
    return r.html
  }
  const raw = (s: string) => `<span class="cm-v-raw">${escapeHtml(s)}</span>`
  const start = (tag: string, fill = false) => {
    open.push({ tag, fill })
    out += tag
  }
  /** Ends the right-aligned part of a line, keeping the styles opened after it. */
  const endFill = () => {
    const at = open.findIndex((t) => t.fill)
    if (at === -1) return
    const kept = open.splice(at).slice(1)
    out += '</span>'.repeat(kept.length + 1)
    for (const t of kept) start(t.tag)
  }
  const lineBreak = () => {
    endFill()
    out += '<br>'
  }
  /** Reads optional arguments and then up to `count` groups after a command. */
  const args = (from: number, count: number): { list: string[]; end: number } => {
    const list: string[] = []
    let j = from
    for (;;) {
      const at = j + /^\s*/.exec(tex.slice(j, j + 40))![0].length
      const option = tex[at] === '[' && list.length < Math.max(1, count)
      if (!option && (tex[at] !== '{' || list.length >= count)) return { list, end: j }
      const e = option ? groupEnd(tex, at, '[', ']') : groupEnd(tex, at)
      if (e === -1) return { list, end: j }
      if (!option) list.push(tex.slice(at + 1, e - 1))
      j = e
    }
  }

  while (i < n) {
    const c = tex[i]
    if (c === '%') {
      const nl = tex.indexOf('\n', i)
      i = nl === -1 ? n : nl
      continue
    }
    if (c === '$') {
      const display = tex[i + 1] === '$'
      const width = display ? 2 : 1
      let close = tex.indexOf(display ? '$$' : '$', i + width)
      while (close !== -1 && tex[close - 1] === '\\') close = tex.indexOf(display ? '$$' : '$', close + 1)
      if (close !== -1) {
        out += renderMath(tex.slice(i + width, close), display, ctx.macros, ctx.key)
        i = close + width
        continue
      }
    }
    if (c === '{') {
      const braced = matchBracedLatexAccent(tex, i)
      if (braced) {
        out += escapeHtml(braced.text)
        i = braced.end
        continue
      }
      const e = groupEnd(tex, i)
      if (e !== -1) {
        out += inner(tex.slice(i + 1, e - 1))
        i = e
        continue
      }
      i++
      continue
    }
    if (c === '}') {
      i++
      continue
    }
    if (c === '\\') {
      const acc = matchLatexAccent(tex, i) ?? matchLatexSpecialLetter(tex, i)
      if (acc) {
        out += escapeHtml(acc.text)
        i = acc.end
        continue
      }
      const next = tex[i + 1]
      if (next === '\\') {
        i += 2 + (/^\*?(?:\s*\[[^\]]*\])?\s*/.exec(tex.slice(i + 2, i + 60))?.[0].length ?? 0)
        if (i < n) lineBreak()
        continue
      }
      if (next === '(' || next === '[') {
        const close = tex.indexOf(next === '(' ? '\\)' : '\\]', i + 2)
        if (close !== -1) {
          out += renderMath(tex.slice(i + 2, close), next === '[', ctx.macros, ctx.key)
          i = close + 2
          continue
        }
      }
      const name = /^[A-Za-z@]+\*?/.exec(tex.slice(i + 1, i + 60))?.[0]
      if (!name) {
        if (next !== undefined) out += escapeHtml(ESCAPES[next] ?? next)
        i += 2
        continue
      }
      const from = i
      const base = name.replace(/\*$/, '')
      i = from + 1 + name.length
      const own = (table: object) => Object.hasOwn(table, base)
      if (Object.hasOwn(ctx.commands, base) && budget > 0) {
        budget--
        const command = ctx.commands[base]
        const optional = command.optional !== undefined && /^\s*\[/.test(tex.slice(i, i + 20)) ? /^\s*\[([^\]]*)\]/.exec(tex.slice(i, i + 400)) : null
        i += optional?.[0].length ?? 0
        const a = args(i, command.args - (command.optional === undefined ? 0 : 1))
        const given = command.optional === undefined ? a.list : [optional?.[1] ?? command.optional, ...a.list]
        if (given.length === command.args) out += inner(expand(command, given).trim())
        else (out += raw(tex.slice(from, a.end))), (complete = false)
        i = command.args ? a.end : i + /^(?:\{\}|\s+)?/.exec(tex.slice(i, i + 40))![0].length
      } else if (base === 'textcolor' || base === 'color') {
        const model = /^\s*\[([^\]]*)\]/.exec(tex.slice(i, i + 40))
        const a = args(i, base === 'color' ? 1 : 2)
        const color = readColor(a.list[0] ?? '', model?.[1].trim(), ctx.colors)
        // A colour that cannot be told does not hide the text.
        const tag = `<span class="cm-v-color"${color ? ` style="--tex-color:${color}"` : ''}>`
        if (base === 'color') start(tag)
        else out += tag + inner(a.list[1] ?? '') + '</span>'
        i = a.end + (base === 'color' ? /^\s*/.exec(tex.slice(a.end, a.end + 40))![0].length : 0)
      } else if (own(SYMBOLS) || base === 'today') {
        out += escapeHtml(base === 'today' ? today(ctx.locale) : SYMBOLS[base])
        // \LaTeX{} ends the command; otherwise it takes the space after it.
        i += /^(?:\{\}|\s+)?/.exec(tex.slice(i, i + 40))![0].length
      } else if (own(DECLARATIONS) || own(SIZES)) {
        const style = own(SIZES) ? `font-size:${clampSize(SIZES[base])}em` : DECLARATIONS[base] && DECLARATION_STYLE[DECLARATIONS[base]]
        if (style) start(`<span style="${style}">`)
        i += /^\s*/.exec(tex.slice(i, i + 40))![0].length
      } else if (own(INLINE_TAGS)) {
        const a = args(i, 1)
        out += INLINE_TAGS[base][0] + inner(a.list[0] ?? '') + INLINE_TAGS[base][1]
        i = a.end
      } else if (own(TEXT_ARGUMENT)) {
        const a = args(i, TEXT_ARGUMENT[base])
        if (a.list.length === TEXT_ARGUMENT[base]) out += inner(a.list[a.list.length - 1])
        else (out += raw(tex.slice(from, a.end))), (complete = false)
        i = a.end
      } else if (base === 'hspace' || base === 'quad') {
        const a = args(i, 1)
        if (/\\(?:fill|stretch)/.test(a.list[0] ?? '')) endFill(), start('<span class="cm-v-fill">', true)
        else out += '&emsp;'
        i = a.end
      } else if (own(SILENT)) {
        i = SILENT[base] ? args(i, SILENT[base]).end : i + /^(?:\{\}|\s+)?/.exec(tex.slice(i, i + 40))![0].length
      } else if (base === 'par' || base === 'newline' || base === 'linebreak') {
        i += /^\s*/.exec(tex.slice(i, i + 40))![0].length
        if (tex.slice(i).trim() !== '') lineBreak()
      } else if (base === 'hfill' || base === 'dotfill' || base === 'hrulefill') {
        endFill()
        start('<span class="cm-v-fill">', true)
        i += /^\s*/.exec(tex.slice(i, i + 40))![0].length
      } else if (base === 'and') {
        out += ' · '
      } else if (REFERENCE.test(base) || CITATION.test(base)) {
        const a = args(i, 1)
        out += `<span class="cm-v-chip cm-v-${REFERENCE.test(base) ? 'ref' : 'cite'}">${escapeHtml(a.list[0] ?? '')}</span>`
        i = a.end
      } else if (base === 'href') {
        const a = args(i, 2)
        out += `<span class="cm-v-link">${inner(a.list[1] ?? a.list[0] ?? '')}</span>`
        i = a.end
      } else if (base === 'url' || base === 'nolinkurl') {
        const a = args(i, 1)
        out += `<span class="cm-v-link">${escapeHtml(a.list[0] ?? '')}</span>`
        i = a.end
      } else if (base === 'includegraphics') {
        const a = args(i, 1)
        out += `<span class="cm-v-chip cm-v-label">${escapeHtml(a.list[0] ?? '')}</span>`
        i = a.end
      } else if (base === 'rule' || base === 'hrule') {
        const a = args(i, base === 'rule' ? 2 : 0)
        const width = base === 'hrule' ? '100%' : cssLength(a.list[0] ?? '')
        // Rules without width or height are struts, which only make room.
        if (width && cssLength(a.list[1] ?? '1pt') !== 0) out += `<span class="cm-v-rule" style="width:${width}"></span>`
        i = a.end
      } else if (base === 'item') {
        const label = /^\s*\[([^\]]*)\]/.exec(tex.slice(i, i + 200))
        if (/\S/.test(out.replace(/<[^>]*>/g, ''))) out += '<br>'
        const bullet = label ? inner(label[1]) : '•'
        if (bullet) out += `${bullet} `
        i += (label?.[0].length ?? 0) + /^\s*/.exec(tex.slice(i + (label?.[0].length ?? 0), i + 240))![0].length
      } else if (base === 'begin') {
        const env = /^\{([^}]*)\}/.exec(tex.slice(i, i + 40))?.[1]
        const e = env ? endOf(tex, env, i) : null
        const body = env && e ? renderEnvironment(env, tex.slice(i + env.length + 2, e.from), ctx, inner) : null
        if (body === null) (out += raw(tex.slice(from, e?.to ?? n))), (complete = false)
        else out += body
        i = e?.to ?? n
      } else {
        // Not known here: show the command as it is written.
        const a = args(i, 9)
        out += raw(tex.slice(from, a.end))
        complete = false
        i = a.end
      }
      continue
    }
    if (c === '~') {
      out += '&nbsp;'
      i++
      continue
    }
    if (tex.startsWith('---', i)) {
      out += '—'
      i += 3
      continue
    }
    if (tex.startsWith('--', i)) {
      out += '–'
      i += 2
      continue
    }
    if (tex.startsWith('``', i) || tex.startsWith("''", i)) {
      out += c === '`' ? '“' : '”'
      i += 2
      continue
    }
    if (c === '\n' && /^\n[ \t]*\n/.test(tex.slice(i, i + 60))) {
      i += /^\s*/.exec(tex.slice(i))![0].length
      if (i < n && out) lineBreak()
      continue
    }
    out += escapeHtml(c)
    i++
  }
  return { html: out + '</span>'.repeat(open.length), complete }
}

/** The \end of an environment that starts before `from`, counting nested ones. */
function endOf(tex: string, env: string, from: number): { from: number; to: number } | null {
  const re = new RegExp(`\\\\(begin|end)\\s*\\{${env.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\}`, 'g')
  re.lastIndex = from
  let depth = 1
  for (let m = re.exec(tex); m; m = re.exec(tex)) {
    depth += m[1] === 'begin' ? 1 : -1
    if (depth === 0) return { from: m.index, to: m.index + m[0].length }
  }
  return null
}

/** Small environments inside a cell or caption: lists, alignment and nested tables. */
function renderEnvironment(env: string, body: string, ctx: RenderContext, inner: (s: string) => string): string | null {
  if (/^tabular[*x]?$/.test(env)) {
    const doc = parseVisual(`\\begin{${env}}${body}\\end{${env}}`)
    const table = doc.nodes[0]
    if (table?.kind !== 'table') return null
    const cell = (tex: string, align?: string) => `<td style="text-align:${align ?? 'left'}">${inner(tex)}</td>`
    return `<table class="cm-v-table nested">${table.rows.map((r) => `<tr>${r.cells.map((x, k) => cell(x.tex, x.align ?? table.colAligns?.[k])).join('')}</tr>`).join('')}</table>`
  }
  if (/^(?:itemize|enumerate|description|center|flushleft|flushright|small|footnotesize)$/.test(env)) return inner(body.replace(/^\s*\[[^\]]*\]/, '').trim())
  if (env === 'minipage') return inner(body.replace(/^(?:\s*\[[^\]]*\])*\s*\{[^}]*\}/, '').trim())
  return null
}
