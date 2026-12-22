import { matchBracedLatexAccent, matchLatexAccent, matchLatexSpecialLetter } from './latexAccents.ts'

/**
 * Finds the LaTeX structures the visual editor renders (headings, formatting,
 * math, lists, figures, tables, references) with their exact source ranges.
 * It is a forgiving scanner, not a TeX implementation: anything it does not
 * recognise is simply left as source.
 */

export type FormatStyle = 'bold' | 'italic' | 'emph' | 'underline' | 'mono' | 'smallcaps' | 'sans' | 'strike' | 'super' | 'sub' | 'upper' | 'plain'
export type ListKind = 'itemize' | 'enumerate' | 'description'

export type VNode =
  /** `rule` is set for headings the document defines itself (\cvsection) with a line under the title. */
  | { kind: 'section'; level: number; from: number; to: number; contentFrom: number; contentTo: number; rule?: boolean; color?: string }
  | { kind: 'format'; style: FormatStyle; from: number; to: number; contentFrom: number; contentTo: number }
  /** \verb|...| and \lstinline: the content is shown exactly as typed. */
  | { kind: 'verb'; from: number; to: number; contentFrom: number; contentTo: number }
  | { kind: 'color'; from: number; to: number; contentFrom: number; contentTo: number; color: string }
  /** Parts of a letter that print their argument: the recipient, \opening, \closing, \encl, \cc, \ps. */
  | { kind: 'letter'; part: string; from: number; to: number; contentFrom: number; contentTo: number }
  /** A command the document defines, with its arguments, and the bullet its \item would get here. */
  | { kind: 'macro'; name: string; from: number; to: number; args: string[]; marker?: string }
  /** Lists that LaTeX writes: \tableofcontents, \printbibliography... */
  | { kind: 'contents'; name: string; detail?: string; from: number; to: number }
  | { kind: 'footnote'; from: number; to: number; contentFrom: number; contentTo: number }
  | { kind: 'caption'; from: number; to: number; contentFrom: number; contentTo: number }
  | { kind: 'link'; from: number; to: number; url: string; contentFrom: number; contentTo: number }
  | { kind: 'ref'; command: string; from: number; to: number; keys: string[] }
  | { kind: 'cite'; command: string; from: number; to: number; keys: string[] }
  | { kind: 'label'; from: number; to: number; name: string }
  | { kind: 'symbol'; from: number; to: number; text: string }
  | { kind: 'math'; display: boolean; from: number; to: number; tex: string }
  | { kind: 'graphic'; from: number; to: number; path: string; options: string }
  /**
   * depth counts all enclosing lists (for indentation); level counts lists of the same kind (for numbering).
   * marker is the bullet or number the list's options ask for: [label=(\alph*)].
   */
  | { kind: 'item'; from: number; to: number; list: ListKind; index: number; depth: number; level: number; label?: string; marker?: string }
  /** stray: it has no partner in this file, which LaTeX will complain about. */
  | { kind: 'begin' | 'end'; name: string; from: number; to: number; title?: string; list?: boolean; stray?: boolean }
  | { kind: 'float'; name: string; from: number; to: number; bodyFrom: number; bodyTo: number }
  | { kind: 'table'; from: number; to: number; rows: TableRow[]; colAligns?: ('left' | 'center' | 'right')[]; hasRules?: boolean; width?: string }
  /** Without a width the rule fills the line. */
  | { kind: 'rule'; from: number; to: number; width?: string; height?: string }
  /** Drawing code (TikZ) that only LaTeX can draw. */
  | { kind: 'drawing'; name: string; from: number; to: number }
  | { kind: 'include'; command: 'input' | 'include' | 'subfile'; target: string; from: number; to: number }
  | { kind: 'maketitle'; from: number; to: number }
  | { kind: 'comment'; from: number; to: number; text: string }
  /**
   * Spacing and line-breaking commands: \vspace, \par, \\, \hfill, \centering. They have no text of their own.
   * 'break', 'space' and 'fill' only occur between two pieces of text on one source line.
   */
  | { kind: 'layout'; from: number; to: number; effect?: LayoutEffect; width?: string }
  /** A brace group, perhaps opened by declarations: {\bfseries\large Name}. LaTeX does not print the braces. */
  | { kind: 'styled'; from: number; to: number; contentFrom: number; contentTo: number; styles: FormatStyle[]; size?: number; scale?: number; align?: Align; color?: string }
  /**
   * A declaration in running text (\bfseries, \small, \color{red}): it applies from its end to `scopeTo`,
   * where its group or environment ends or another declaration replaces it.
   * `scale` is relative to the text around it, `size` to the document's text.
   */
  | { kind: 'declare'; name: string; from: number; to: number; scopeTo: number; style?: FormatStyle; scale?: number; color?: string }

export type Align = 'left' | 'center' | 'right'
export type LayoutEffect = 'right' | 'pagebreak' | 'break' | 'space' | 'fill' | 'align-left' | 'align-center' | 'align-right'

export interface TableCell {
  tex: string
  span: number
  /** Alignment from \multicolumn's column spec, when given. */
  align?: 'left' | 'center' | 'right'
}

export interface TableRow {
  cells: TableCell[]
  /** A horizontal rule is drawn above this row. */
  ruleAbove: boolean
}

/** \newcommand{\name}[args][optional]{body} */
export interface UserCommand {
  args: number
  /** Default of the first argument, when that one is optional. */
  optional?: string
  body: string
}

export interface VisualDoc {
  nodes: VNode[]
  /** Everything up to and including `\begin{document}`, when the file has a preamble. */
  preamble: { from: number; to: number } | null
  title?: string
  author?: string
  date?: string
  /** Commands defined in this document, by name without the backslash. */
  commands: Record<string, UserCommand>
  /** \definecolor, as CSS colours. */
  colors: Record<string, string>
  /** What the letter class prints around a letter. */
  letter?: { address?: string; signature?: string; name?: string }
  /** Whether the document's own section style has a line under the title. */
  sectionRule: boolean
  /** For dates and the words LaTeX adds, e.g. 'de-DE'. */
  locale: string
  /** Math macros from \newcommand and \DeclareMathOperator, for KaTeX. */
  macros: Record<string, string>
  /** \graphicspath entries, relative to the document. */
  graphicsPaths: string[]
  /** Environments whose content is shown exactly as typed. */
  verbatim: { from: number; to: number }[]
  /** Commands that are not recognised, and so stay in view as source. */
  unknown: { from: number; to: number }[]
  /** Body text that is copied elsewhere: \title{...} after \begin{document}. */
  copied: { from: number; to: number }[]
  /** White space at the start of body lines, which LaTeX ignores. */
  indents: { from: number; to: number }[]
}

const SECTION_LEVEL: Record<string, number> = {
  part: 0,
  chapter: 1,
  section: 2,
  subsection: 3,
  subsubsection: 4,
  paragraph: 5,
  subparagraph: 6
}

const FORMAT: Record<string, FormatStyle> = {
  textbf: 'bold',
  textit: 'italic',
  textsl: 'italic',
  emph: 'emph',
  underline: 'underline',
  uline: 'underline',
  texttt: 'mono',
  textsc: 'smallcaps',
  textsf: 'sans',
  sout: 'strike',
  textsuperscript: 'super',
  textsubscript: 'sub',
  MakeUppercase: 'upper',
  textrm: 'plain',
  textnormal: 'plain',
  textup: 'plain',
  textmd: 'plain',
  mbox: 'plain'
}

const REF = new Set(['ref', 'eqref', 'pageref', 'autoref', 'cref', 'Cref', 'nameref', 'vref', 'labelcref'])
const CITE = new Set(['cite', 'citep', 'citet', 'citeauthor', 'citeyear', 'textcite', 'parencite', 'autocite', 'footcite', 'nocite', 'fullcite', 'Cite', 'Textcite', 'Parencite', 'Autocite'])
const MATH_ENVS = new Set(['equation', 'align', 'gather', 'multline', 'eqnarray', 'flalign', 'alignat', 'displaymath', 'math', 'dmath'])
const VERBATIM_ENVS = new Set(['verbatim', 'Verbatim', 'lstlisting', 'minted', 'comment', 'filecontents'])
/** Environments that draw a picture from code. */
const DRAWING_ENVS = new Set(['tikzpicture', 'pgfpicture', 'circuitikz', 'forest', 'tikzcd'])
/** Brace arguments that set up an environment rather than being printed. */
const ENV_ARGS: Record<string, number> = {
  minipage: 1, multicols: 1, adjustbox: 1, wrapfigure: 2, wraptable: 2, subfigure: 1, subtable: 1, column: 1, spacing: 1,
  adjustwidth: 2, thebibliography: 1, tabbing: 0, sideways: 0, turn: 1, rotate: 1, addmargin: 1
}
/** Environments whose brace argument is a title. */
const TITLE_ENVS = new Set(['frame', 'block', 'alertblock', 'exampleblock', 'letterblock'])
const TABULAR_ENVS = new Set(['tabular', 'tabular*', 'tabularx', 'tabulary', 'longtable'])
const FLOAT_ENVS = new Set(['figure', 'figure*', 'table', 'table*', 'wrapfigure', 'sidewaysfigure', 'sidewaystable'])
const LISTS = new Set<string>(['itemize', 'enumerate', 'description'])

export const SYMBOLS: Record<string, string> = {
  LaTeX: 'LaTeX',
  LaTeXe: 'LaTeX2ε',
  TeX: 'TeX',
  ldots: '…',
  dots: '…',
  textbackslash: '\\',
  textasciitilde: '~',
  textendash: '–',
  textemdash: '—',
  copyright: '©',
  textregistered: '®',
  texttrademark: '™',
  S: '§',
  P: '¶',
  ss: 'ß',
  o: 'ø',
  O: 'Ø',
  aa: 'å',
  AA: 'Å',
  ae: 'æ',
  AE: 'Æ',
  oe: 'œ',
  OE: 'Œ',
  euro: '€',
  pounds: '£',
  textbar: '|',
  textbullet: '•',
  textperiodcentered: '·',
  textellipsis: '…',
  textquoteleft: '‘',
  textquoteright: '’',
  textquotedblleft: '“',
  textquotedblright: '”',
  textless: '<',
  textgreater: '>',
  textasciicircum: '^',
  textunderscore: '_',
  textdegree: '°',
  quad: '\u2003',
  qquad: '\u2003\u2003',
  enspace: '\u2002',
  thinspace: '\u2009',
  l: 'ł',
  L: 'Ł',
  dag: '†',
  ddag: '‡',
  textdagger: '†',
  textdaggerdbl: '‡',
  textasteriskcentered: '∗',
  textquotesingle: "'",
  textquotedbl: '"',
  quotedblbase: '„',
  quotesinglbase: '‚',
  glqq: '„',
  grqq: '“',
  flqq: '«',
  frqq: '»',
  guillemotleft: '«',
  guillemotright: '»',
  guilsinglleft: '‹',
  guilsinglright: '›',
  textpm: '±',
  texttimes: '×',
  textonehalf: '½',
  textnumero: '№',
  textsection: '§',
  texteuro: '€',
  textsterling: '£',
  textcopyright: '©',
  textvisiblespace: '␣',
  textbraceleft: '{',
  textbraceright: '}',
  textdollar: '$',
  textemspace: '\u2003',
  slash: '/',
  nobreakspace: '\u00a0'
}

/** Escaped characters and the short spacing macros \, \; \! and friends. */
export const ESCAPES: Record<string, string> = { '%': '%', '&': '&', '#': '#', $: '$', _: '_', '{': '{', '}': '}', ',': '\u2009', ';': '\u2005', ':': '\u2005', ' ': ' ', '!': '', '-': '', '/': '', '@': '' }

/** Commands that only move things around on the page. Values are their number of brace arguments. */
const LAYOUT: Record<string, number> = {
  vspace: 1, hspace: 1, addvspace: 1, enlargethispage: 1, thispagestyle: 1, pagestyle: 1, setlength: 2, addtolength: 2,
  par: 0, noindent: 0, indent: 0, smallskip: 0, medskip: 0, bigskip: 0, hfill: 0, vfill: 0, hfil: 0, vfil: 0,
  dotfill: 0, hrulefill: 0, newline: 0, linebreak: 0, nolinebreak: 0, nopagebreak: 0, centering: 0, raggedright: 0, raggedleft: 0,
  pagenumbering: 1, setcounter: 2, addtocounter: 2, bibliographystyle: 1, definecolor: 3, colorlet: 2, hypersetup: 1, captionsetup: 1, setlist: 1,
  addcontentsline: 3, markboth: 2, markright: 1, phantomsection: 0, sloppy: 0, fussy: 0, frenchspacing: 0, allowdisplaybreaks: 0, FloatBarrier: 0,
  singlespacing: 0, onehalfspacing: 0, doublespacing: 0, flushbottom: 0, raggedbottom: 0, columnbreak: 0,
  strut: 0, leavevmode: 0, selectfont: 0, normalsize: 0, relax: 0, null: 0, break: 0, newpage: 0, clearpage: 0, cleardoublepage: 0, pagebreak: 0
}
/** \itemsep0pt, \parskip=4pt, \setlength\parindent{0pt}: lengths set without braces. */
const LENGTH = /^\\(?:(?:itemsep|parskip|parindent|parsep|topsep|partopsep|leftmargin|rightmargin|tabcolsep|baselineskip|leftskip|rightskip)\s*=?\s*-?[\d.]+\s*(?:pt|em|ex|cm|mm|in|bp|pc|sp)\b|(?:setlength|addtolength)\s*\\[A-Za-z]+\s*(?=\{))/
/** Lists LaTeX writes itself. The value is their number of brace arguments. */
const CONTENTS: Record<string, number> = { tableofcontents: 0, listoffigures: 0, listoftables: 0, printbibliography: 0, bibliography: 1, printglossary: 0, printglossaries: 0, printindex: 0 }
const LETTER_PARTS = new Set(['opening', 'closing', 'encl', 'cc', 'ps'])
const PAGE_BREAKS = new Set(['newpage', 'clearpage', 'cleardoublepage', 'pagebreak'])
const LINE_BREAKS = new Set(['newline', 'linebreak', 'par', 'break'])
const FILLS = new Set(['hfill', 'hfil', 'dotfill', 'hrulefill'])
export const ALIGNMENTS: Record<string, Align> = { centering: 'center', raggedleft: 'right', raggedright: 'left' }

/** Font declarations that may open a brace group, and how they look. */
export const DECLARATIONS: Record<string, FormatStyle | null> = {
  bfseries: 'bold', bf: 'bold', itshape: 'italic', it: 'italic', slshape: 'italic', sl: 'italic', em: 'emph',
  scshape: 'smallcaps', sc: 'smallcaps', ttfamily: 'mono', tt: 'mono', sffamily: 'sans', sf: 'sans',
  mdseries: null, upshape: null, normalfont: null, rmfamily: null, selectfont: null, normalsize: null,
  centering: null, raggedright: null, raggedleft: null
}
/** LaTeX's size commands relative to the body text size. */
export const SIZES: Record<string, number> = { tiny: 0.5, scriptsize: 0.7, footnotesize: 0.8, small: 0.9, large: 1.2, Large: 1.44, LARGE: 1.73, huge: 2.07, Huge: 2.49 }

/** Sizes are kept within what reads well on screen. */
export const clampSize = (size: number): number => Math.max(0.7, Math.min(size, 1.85))
/** Declarations that undo others: \upshape ends italics. */
const RESETS: Record<string, FormatStyle[]> = {
  normalfont: ['bold', 'italic', 'emph', 'smallcaps', 'mono', 'sans'], mdseries: ['bold'], upshape: ['italic', 'emph', 'smallcaps'], rmfamily: ['mono', 'sans']
}

const NAMED_COLORS: Record<string, string> = {
  black: '#000000', white: '#ffffff', red: '#ff0000', green: '#00ff00', blue: '#0000ff', cyan: '#00ffff', magenta: '#ff00ff', yellow: '#ffff00',
  gray: '#808080', grey: '#808080', darkgray: '#404040', lightgray: '#bfbfbf', brown: '#bf8040', lime: '#bfff00', olive: '#808000', orange: '#ff8000',
  pink: '#ffbfbf', purple: '#bf0040', teal: '#008080', violet: '#800080', navy: '#000080', maroon: '#800000'
}

const hex = (parts: number[]) => `#${parts.map((p) => Math.round(Math.max(0, Math.min(255, p))).toString(16).padStart(2, '0')).join('')}`

/** An xcolor colour as #rrggbb: a name, a mix such as blue!40!black, or a value in a model. Null when unknown. */
export function readColor(spec: string, model: string | undefined, colors: Record<string, string>): string | null {
  const value = spec.trim()
  const parts = value.split(',').map(Number)
  if (model && model !== 'named') {
    if (model === 'HTML') return /^[0-9a-fA-F]{6}$/.test(value) ? `#${value.toLowerCase()}` : null
    if (parts.some((p) => !Number.isFinite(p))) return null
    if (model === 'RGB' && parts.length === 3) return hex(parts)
    if (model === 'rgb' && parts.length === 3) return hex(parts.map((p) => p * 255))
    if (model === 'gray' && parts.length === 1) return hex([parts[0], parts[0], parts[0]].map((p) => p * 255))
    if (model === 'cmyk' && parts.length === 4) return hex(parts.slice(0, 3).map((p) => 255 * (1 - Math.min(1, p + parts[3]))))
    return null
  }
  const steps = value.split('!')
  const named = (name: string) => (Object.hasOwn(colors, name) ? colors[name] : Object.hasOwn(NAMED_COLORS, name) ? NAMED_COLORS[name] : null)
  let color = named(steps[0])
  for (let k = 1; color && k < steps.length; k += 2) {
    const share = Number(steps[k]) / 100
    const other = steps[k + 1] === undefined ? '#ffffff' : named(steps[k + 1])
    if (!other || !(share >= 0 && share <= 1)) return null
    const channel = (c: string, n: number) => parseInt(c.slice(1 + 2 * n, 3 + 2 * n), 16)
    const base: string = color
    color = hex([0, 1, 2].map((n) => channel(base, n) * share + channel(other, n) * (1 - share)))
  }
  return color
}

const LOCALES: Record<string, string> = {
  british: 'en-GB', UKenglish: 'en-GB', german: 'de-DE', ngerman: 'de-DE', nswissgerman: 'de-CH', swissgerman: 'de-CH', austrian: 'de-AT', naustrian: 'de-AT',
  french: 'fr-FR', italian: 'it-IT', spanish: 'es-ES', dutch: 'nl-NL', portuguese: 'pt-PT'
}

/** The language of a document: the last one loaded with babel, American English without it. */
function localeOf(preamble: string): string {
  const babel = /\\usepackage\s*\[([^\]]*)\]\s*\{babel\}/.exec(preamble)?.[1] ?? /\\setdefaultlanguage\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/.exec(preamble)?.[1] ?? ''
  const names = babel.split(',').map((name) => name.trim())
  const main = names.find((name) => name.startsWith('main='))?.slice(5) ?? names[names.length - 1]
  return LOCALES[main] ?? 'en-US'
}

/** Today's date as \today prints it. */
export function today(locale: string): string {
  return new Date().toLocaleDateString(locale, { day: 'numeric', month: 'long', year: 'numeric' })
}

/** Index just past a balanced group starting at `start` (which must hold `open`), or -1. */
export function groupEnd(text: string, start: number, open = '{', close = '}'): number {
  if (text[start] !== open) return -1
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') {
      i++
      continue
    }
    if (c === '%') {
      const nl = text.indexOf('\n', i)
      if (nl === -1) return -1
      i = nl
      continue
    }
    if (c === open) depth++
    else if (c === close && --depth === 0) return i + 1
  }
  return -1
}

/** Like groupEnd for a URL or path, where % is an ordinary character. */
function rawGroupEnd(text: string, start: number): number {
  if (text[start] !== '{') return -1
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return i + 1
    else if (c === '\n' && text[i + 1] === '\n') return -1
  }
  return -1
}

/** The one brace argument of \url and friends, after white space. */
function readUrl(text: string, pos: number): { from: number; to: number; end: number } | null {
  const start = pos + /^[ \t]*\n?[ \t]*/.exec(text.slice(pos, pos + 80))![0].length
  const end = rawGroupEnd(text, start)
  return end === -1 ? null : { from: start + 1, to: end - 1, end }
}

const CM_PER_INCH = 2.54

/**
 * A TeX length as CSS: "2cm", "0.5\linewidth" (a percentage) or "1.5em". Null when it cannot
 * be told, 0 for lengths that take no room.
 */
export function cssLength(tex: string): string | 0 | null {
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)?)\s*(pt|bp|cm|mm|in|em|ex|pc|\\(?:line|text|column|paper)width|\\hsize)\b/.exec(tex)
  if (!m) return null
  const n = m[1] === '' || m[1] === '+' ? 1 : m[1] === '-' ? -1 : Number(m[1])
  if (!Number.isFinite(n) || n <= 0) return 0
  switch (m[2]) {
    case 'pt':
    case 'bp':
      return `${round(n / 10)}em`
    case 'cm':
      return `${round((n / CM_PER_INCH) * 7.2)}em`
    case 'mm':
      return `${round((n / CM_PER_INCH) * 0.72)}em`
    case 'in':
      return `${round(n * 7.2)}em`
    case 'pc':
      return `${round(n * 1.2)}em`
    case 'em':
      return `${round(n)}em`
    case 'ex':
      return `${round(n * 0.45)}em`
    default:
      return `${round(Math.min(1, n) * 100)}%`
  }
}

const round = (n: number) => Math.round(n * 100) / 100

interface Args {
  options: { from: number; to: number }[]
  args: { from: number; to: number }[]
  end: number
}

/**
 * Reads `[opt]` groups and `count` brace groups after a command name. Ranges are the
 * contents inside the brackets. Returns null when a required group is missing.
 */
function readArgs(text: string, pos: number, count: number, maxOptions = 2): Args | null {
  const out: Args = { options: [], args: [], end: pos }
  let i = pos
  const skipSpace = () => {
    // Arguments may follow on the next line, but never across a blank line.
    let newlines = 0
    while (i < text.length && /\s/.test(text[i])) {
      if (text[i] === '\n' && ++newlines > 1) return
      i++
    }
  }
  skipSpace()
  while (out.options.length < maxOptions && text[i] === '[' && out.args.length === 0) {
    const e = groupEnd(text, i, '[', ']')
    if (e === -1) return null
    out.options.push({ from: i + 1, to: e - 1 })
    i = e
    skipSpace()
  }
  for (let k = 0; k < count; k++) {
    if (k > 0) skipSpace()
    if (text[i] !== '{') return null
    const e = groupEnd(text, i)
    if (e === -1) return null
    out.args.push({ from: i + 1, to: e - 1 })
    i = e
  }
  out.end = i
  return out
}

/** True when a `%` earlier on the line comments out a position. */
function commentedOut(text: string, pos: number): boolean {
  for (let i = text.lastIndexOf('\n', pos - 1) + 1; i < pos; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '%') return true
  }
  return false
}

/** Finds the \end that closes an environment, skipping environments of the same name inside it. */
function findEnd(text: string, name: string, from: number, verbatim = false): { from: number; to: number } | null {
  const token = `\\end{${name}}`
  const nested = `\\begin{${name}}`
  let depth = 1
  let begin = verbatim ? -1 : text.indexOf(nested, from)
  for (let at = text.indexOf(token, from); at !== -1; at = text.indexOf(token, at + token.length)) {
    for (; begin !== -1 && begin < at; begin = text.indexOf(nested, begin + nested.length)) if (!commentedOut(text, begin)) depth++
    if (!verbatim && commentedOut(text, at)) continue
    if (--depth === 0) return { from: at, to: at + token.length }
  }
  return null
}

function lineEnd(text: string, i: number): number {
  const nl = text.indexOf('\n', i)
  return nl === -1 ? text.length : nl
}

/** Removes the bits of a math environment KaTeX does not understand. */
export function cleanMath(tex: string): string {
  return tex
    .replace(/\\label\s*\{[^}]*\}/g, '')
    .replace(/\\(?:nonumber|notag)\b/g, '')
    .replace(/(^|[^\\])%[^\n]*/g, '$1')
    .trim()
}

/** \newcommand{\R}{\mathbb{R}}, \newcommand\R{...}, \renewcommand, \def\R{...} */
const DEFINITION = /\\(?:(?:re)?new|provide)command\*?\s*\{?\s*(\\[A-Za-z@]+)\s*\}?\s*(?:\[(\d)\])?\s*(?:\[([^\]]*)\])?\s*\{|\\def\s*(\\[A-Za-z@]+)\s*\{/

/** Records a definition and returns where it ends, or -1. */
function define(text: string, m: RegExpExecArray, doc: VisualDoc): number {
  const start = m.index + m[0].length - 1
  const e = groupEnd(text, start)
  if (e === -1) return -1
  const name = m[1] ?? m[4]
  const body = text.slice(start + 1, e - 1)
  doc.macros[name] = body
  doc.commands[name.slice(1)] = { args: Number(m[2] ?? 0), optional: m[3], body }
  return e
}

/**
 * What a command prints when it is a heading of the document's own, such as
 * \newcommand{\cvsection}[1]{\vspace{6pt}{\large\bfseries #1}\par\hrule}: only its
 * argument, with formatting around it and perhaps a line below.
 */
function ownHeading(name: string, command: UserCommand, colors: Record<string, string>): { level: number; rule: boolean; color?: string } | null {
  if (command.args !== 1 || command.optional !== undefined || !/section|heading|title/i.test(name)) return null
  const body = command.body.replace(/(^|[^\\])%[^\n]*/g, '$1')
  const rest = body
    .replace(/\\(?:vspace|hspace|addvspace|color|textcolor|setlength|addtolength|fontsize|rule|phantomsection|needspace|hrule|titlerule|noindent|nopagebreak)\*?(?![A-Za-z])(?:\s*\[[^\]]*\])*(?:\s*\{(?!\s*#1)[^{}#]*\})*/g, '')
    .replace(/\\vskip\s*-?[\d.]+\s*[a-z]{2}/g, '')
    .replace(/\\(?:sub)*section\*?/g, '')
    .replace(/\\([A-Za-z]+)\*?/g, (all, command: string) => (Object.hasOwn(FORMAT, command) || Object.hasOwn(DECLARATIONS, command) || Object.hasOwn(SIZES, command) || LAYOUT[command] === 0 ? '' : all))
    .replace(/\\\\(?:\[[^\]]*\])?|[{}\s]/g, '')
  if (rest !== '#1') return null
  const color = /\\(?:text)?color\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}/.exec(body)
  return {
    level: /subsub/i.test(name) ? 4 : /sub/i.test(name) ? 3 : 2,
    rule: /\\(?:hrule|titlerule|hrulefill)\b|\\rule\s*(?:\[[^\]]*\])?\s*\{\s*\\(?:text|line|column)width/.test(body),
    color: (color && readColor(color[2], color[1], colors)) ?? undefined
  }
}

/** True for a command that only starts or ends a list, or adds space: \newcommand{\listStart}{\begin{itemize}[leftmargin=*]}. */
function printsNothing(command: UserCommand): boolean {
  if (command.args || !command.body.trim()) return false
  return command.body
    .replace(/(^|[^\\])%[^\n]*/g, '$1')
    .replace(/\\(?:begin|end)\s*\{(?:itemize|enumerate|description)\*?\}(?:\s*\[(?:[^\]{}]|\{[^{}]*\})*\])?/g, '')
    .replace(/\\(?:vspace|addvspace|setlength|addtolength)\*?(?:\s*\{[^{}]*\}|\s*\\[A-Za-z]+(?=\s*\{))+/g, '')
    .replace(/\\(?:smallskip|medskip|bigskip|par|noindent|relax)(?![A-Za-z])/g, '')
    .trim() === ''
}

function parsePreamble(text: string, doc: VisualDoc, from: number, to: number): void {
  const pre = text.slice(from, to)
  const grab = (cmd: string): string | undefined => {
    const m = new RegExp(`\\\\${cmd}\\s*(?:\\[[^\\]]*\\])?\\s*\\{`).exec(pre)
    if (!m) return undefined
    const start = m.index + m[0].length - 1
    const e = groupEnd(pre, start)
    return e === -1 ? undefined : pre.slice(start + 1, e - 1).trim()
  }
  doc.title ??= grab('title')
  doc.author ??= grab('author')
  doc.date ??= grab('date')

  let m: RegExpExecArray | null
  const definitions = new RegExp(DEFINITION, 'g')
  while ((m = definitions.exec(pre))) define(pre, m, doc)
  const op = /\\DeclareMathOperator(\*?)\s*\{\s*(\\[A-Za-z]+)\s*\}\s*\{([^}]*)\}/g
  while ((m = op.exec(pre))) doc.macros[m[2]] = m[1] ? `\\operatorname*{${m[3]}}` : `\\operatorname{${m[3]}}`

  for (const c of pre.matchAll(/\\definecolor\s*\{([^}]*)\}\s*\{([^}]*)\}\s*\{([^}]*)\}|\\colorlet\s*\{([^}]*)\}\s*\{([^}]*)\}/g)) {
    const color = c[1] === undefined ? readColor(c[5], undefined, doc.colors) : readColor(c[3], c[2].trim(), doc.colors)
    if (color) doc.colors[(c[1] ?? c[4]).trim()] = color
  }
  doc.locale = localeOf(pre)
  // titlesec: \titleformat{\section}{...}[\titlerule]
  const format = /\\titleformat\*?\s*\{?\s*\\section\s*\}?[^\n]*(?:\n[ \t{}[\]][^\n]*)*/.exec(pre)?.[0]
  doc.sectionRule = format !== undefined && /\\titlerule|\\hrule|\\rule\b/.test(format)
  if (/\\documentclass\s*(?:\[[^\]]*\])?\s*\{letter\}/.test(pre)) {
    doc.letter = { address: grab('address'), signature: grab('signature'), name: grab('name') }
  }

  const gp = /\\graphicspath\s*\{((?:\s*\{[^}]*\}\s*)*)\}/.exec(pre)
  if (gp) doc.graphicsPaths = [...gp[1].matchAll(/\{([^}]*)\}/g)].map((x) => x[1])
}

/** Length of a \begin{x} or \end{x} at a position, and how it changes the nesting. */
function envMark(text: string, i: number): { length: number; step: number } | null {
  if (text[i] !== '\\' || (text[i + 1] !== 'b' && text[i + 1] !== 'e')) return null
  const m = /^\\(begin|end)\s*\{[^}]*\}/.exec(text.slice(i, i + 60))
  return m ? { length: m[0].length, step: m[1] === 'begin' ? 1 : -1 } : null
}

export function parseTable(body: string): TableRow[] {
  // Drop comments, then split rows on \\ outside braces and nested environments.
  const clean = body.replace(/(^|[^\\])%[^\n]*/g, '$1')
  const rows: TableRow[] = []
  let depth = 0
  let cur = ''
  const parts: string[] = []
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i]
    const mark = envMark(clean, i)
    if (mark) {
      depth += mark.step
      cur += clean.slice(i, i + mark.length)
      i += mark.length - 1
      continue
    }
    if (c === '\\' && (clean[i + 1] === '\\' || /^\\tabularnewline\b/.test(clean.slice(i, i + 16))) && depth === 0) {
      parts.push(cur)
      cur = ''
      i += clean[i + 1] === '\\' ? 1 : 14
      // \\* and an optional row spacing argument: \\[2pt]
      if (clean[i + 1] === '*') i++
      const rest = clean.slice(i + 1, i + 60)
      const sp = /^\s*\[[^\]]*\]/.exec(rest)
      if (sp) i += sp[0].length
      continue
    }
    if (c === '\\') {
      cur += c + (clean[i + 1] ?? '')
      i++
      continue
    }
    if (c === '{') depth++
    if (c === '}') depth--
    cur += c
  }
  parts.push(cur)

  let pendingRule = false
  for (const raw of parts) {
    let part = raw
    // Rules may appear before the first cell of a row.
    const rule = /^\s*(?:\\(?:hline|toprule|midrule|bottomrule|endhead|endfirsthead|endfoot|endlastfoot)\b(?:\[[^\]]*\])?|\\(?:cline|cmidrule)(?:\([^)]*\))?\{[^}]*\}|\\(?:addlinespace|specialrule|noalign|rowcolor)(?:\[[^\]]*\])?(?:\{[^}]*\})*)\s*/
    let r: RegExpExecArray | null
    while ((r = rule.exec(part))) {
      if (/^\s*\\(?:hline|toprule|midrule|bottomrule|cline|cmidrule)/.test(r[0])) pendingRule = true
      part = part.slice(r[0].length)
    }
    if (part.trim() === '') continue
    const cells: TableCell[] = []
    let d = 0
    let cell = ''
    for (let i = 0; i < part.length; i++) {
      const c = part[i]
      const mark = envMark(part, i)
      if (mark) {
        d += mark.step
        cell += part.slice(i, i + mark.length)
        i += mark.length - 1
        continue
      }
      if (c === '\\') {
        cell += c + (part[i + 1] ?? '')
        i++
        continue
      }
      if (c === '{') d++
      if (c === '}') d--
      if (c === '&' && d === 0) {
        cells.push(toCell(cell))
        cell = ''
      } else cell += c
    }
    cells.push(toCell(cell))
    rows.push({ cells, ruleAbove: pendingRule })
    pendingRule = false
  }
  // A rule after the last row is drawn as the table's bottom border.
  if (pendingRule && rows.length) rows.push({ cells: [], ruleAbove: true })
  return rows
}

/** Parses a LaTeX tabular column specification (e.g. `l c r`, `@{ }l p{4cm}*{2}{r}`) into per-column alignments. */
export function parseColumnSpec(spec: string): ('left' | 'center' | 'right')[] {
  const out: ('left' | 'center' | 'right')[] = []
  let i = 0
  const n = spec.length
  while (i < n) {
    const c = spec[i]
    if (/\s|\|/.test(c)) {
      i++
      continue
    }
    // Skip @{...}, !{...}, >{...}, <{...}
    if (c === '@' || c === '!' || c === '>' || c === '<') {
      const e = spec[i + 1] === '{' ? groupEnd(spec, i + 1) : -1
      i = e !== -1 ? e : i + 1
      continue
    }
    // Handle *{N}{subspec}
    if (c === '*') {
      const a = readArgs(spec, i + 1, 2, 0)
      if (a) {
        const count = Math.min(20, Math.max(0, Number(spec.slice(a.args[0].from, a.args[0].to)) || 0))
        const sub = parseColumnSpec(spec.slice(a.args[1].from, a.args[1].to))
        for (let k = 0; k < count; k++) out.push(...sub)
        i = a.end
        continue
      }
    }
    if (c === 'l' || c === 'L' || c === 'X') {
      out.push('left')
      i++
    } else if (c === 'c' || c === 'C') {
      out.push('center')
      i++
    } else if (c === 'r' || c === 'R' || c === 'S') {
      out.push('right')
      i++
      if (spec[i] === '[') {
        const e = groupEnd(spec, i, '[', ']')
        if (e !== -1) i = e
      }
    } else if (c === 'p' || c === 'm' || c === 'b') {
      out.push('left')
      const e = spec[i + 1] === '{' ? groupEnd(spec, i + 1) : -1
      i = e !== -1 ? e : i + 1
    } else {
      i++
    }
  }
  return out
}

function toCell(raw: string): TableCell {
  const tex = raw.trim()
  const mc = /^\\multicolumn\s*\{(\d+)\}\s*\{([^}]*)\}\s*\{([\s\S]*)\}$/.exec(tex)
  if (mc) {
    const spec = mc[2].replace(/[|\s]/g, '')
    const align = spec.startsWith('c') ? 'center' : spec.startsWith('r') ? 'right' : spec.startsWith('l') ? 'left' : undefined
    return { tex: mc[3].trim(), span: Number(mc[1]), align }
  }
  return { tex, span: 1 }
}

/** Reads `{\bfseries\large ...}`: a group that opens with font declarations. */
function readDeclarations(text: string, open: number, baseSize: number, colors: Record<string, string>): Extract<VNode, { kind: 'styled' }> | null {
  // Most groups do not start with a command; look before searching for the end.
  if (!/^\{\s*\\[A-Za-z]/.test(text.slice(open, open + 60))) return null
  const end = groupEnd(text, open)
  if (end === -1) return null
  let align: Align | undefined
  let color: string | undefined
  const styles: FormatStyle[] = []
  let size: number | undefined
  let i = open + 1
  let found = false
  for (;;) {
    const ws = /^\s*/.exec(text.slice(i, i + 200))![0].length
    const m = /^\\([A-Za-z]+)\b\s*/.exec(text.slice(i + ws, i + ws + 40))
    if (!m) break
    const name = m[1]
    let to = i + ws + m[0].length
    if (Object.hasOwn(DECLARATIONS, name)) {
      const style = DECLARATIONS[name]
      if (style && !styles.includes(style)) styles.push(style)
      align = ALIGNMENTS[name] ?? align
    } else if (Object.hasOwn(SIZES, name)) {
      size = SIZES[name]
    } else if (name === 'color') {
      const a = readArgs(text, to, 1, 1)
      const value = a && readColor(text.slice(a.args[0].from, a.args[0].to), a.options[0] && text.slice(a.options[0].from, a.options[0].to).trim(), colors)
      if (!a || !value) break
      color = value
      to = a.end
    } else if (name === 'fontsize') {
      const a = readArgs(text, to, 2, 0)
      if (!a) break
      const pt = parseFloat(text.slice(a.args[0].from, a.args[0].to))
      if (pt > 0) size = pt / baseSize
      to = a.end
    } else break
    found = true
    i = to
  }
  if (!found) return null
  // Text starts after the declarations and the space that ends them.
  const contentFrom = i + (/^\s*/.exec(text.slice(i, i + 200))![0].length)
  return { kind: 'styled', from: open, to: end, contentFrom: Math.min(contentFrom, end - 1), contentTo: end - 1, styles, size, align, color }
}

/** Where the text after a declaration starts: TeX drops the space that ends a command. */
function declarationEnd(text: string, pos: number): number {
  return pos + (text.startsWith('{}', pos) ? 2 : /^[ \t]*/.exec(text.slice(pos, pos + 80))![0].length)
}

/** The end of the space after a line break inside a line, or 0 when no text follows on that line. */
function midLine(text: string, from: number, to: number): number {
  const rest = text.slice(to, lineEnd(text, to))
  if (/^\s*(?:%|$)/.test(rest) || /^\s*\\(?:end|vspace|vskip|\\|smallskip|medskip|bigskip|par\b|hline)/.test(rest)) return 0
  if (text.slice(text.lastIndexOf('\n', from - 1) + 1, from).trim() === '') return 0
  return to + /^[ \t]*/.exec(rest)![0].length
}

/** The content range of \verb|...| (or a {...} group for \lstinline). */
function readVerb(text: string, pos: number): { from: number; to: number } | null {
  const open = text[pos]
  if (!open || /[\sA-Za-z*]/.test(open)) return null
  const to = open === '{' ? rawGroupEnd(text, pos) - 1 : text.indexOf(open, pos + 1)
  return to > pos && to <= lineEnd(text, pos) ? { from: pos + 1, to } : null
}

function counter(style: string, n: number): string {
  if (style === 'alph' || style === 'a') return String.fromCharCode(96 + n)
  if (style === 'Alph' || style === 'A') return String.fromCharCode(64 + n)
  if (style === 'roman' || style === 'i') return roman(n)
  if (style === 'Roman' || style === 'I') return roman(n).toUpperCase()
  return String(n)
}

export function roman(n: number): string {
  const table: [number, string][] = [[50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]
  let out = ''
  for (const [v, s] of table) while (n >= v) (out += s), (n -= v)
  return out
}

/** The bullet a list's options set: [label=--], [label=(\alph*)] or the short [(a)]. */
function listMarker(kind: ListKind, options: string | undefined, n: number): string | undefined {
  if (!options) return undefined
  const short = kind === 'enumerate' && /^([^A-Za-z0-9]*)([AaIi1])([^A-Za-z0-9]*)$/.exec(options)
  if (short) return short[1] + counter(short[2], n) + short[3]
  const at = /(?:^|,)\s*label\s*=\s*/.exec(options)
  if (!at) return undefined
  const from = at.index + at[0].length
  const braced = options[from] === '{' ? groupEnd(options, from) : -1
  const label = braced !== -1 ? options.slice(from + 1, braced - 1) : /^[^,]*/.exec(options.slice(from))![0]
  return label.replace(/\\(alph|Alph|arabic|roman|Roman)\s*(?:\*|\{\w+\})/g, (_, style: string) => counter(style, n)).trim()
}

export function parseVisual(text: string): VisualDoc {
  const doc: VisualDoc = { nodes: [], preamble: null, commands: {}, colors: {}, macros: {}, graphicsPaths: [], verbatim: [], unknown: [], copied: [], indents: [], sectionRule: false, locale: 'en-US' }
  const nodes = doc.nodes
  const n = text.length

  let start = 0
  const beginDoc = /^[^%\n]*?(\\begin\s*\{document\})/m.exec(text)
  if (beginDoc) {
    const at = beginDoc.index + beginDoc[0].length - beginDoc[1].length
    const to = at + beginDoc[1].length
    doc.preamble = { from: 0, to }
    parsePreamble(text, doc, 0, at)
    start = to
  } else {
    parsePreamble(text, doc, 0, n)
  }

  // {\fontsize{16}{19}\selectfont ...} sizes are relative to the class's body size.
  const baseSize = Number(/\\documentclass\s*\[[^\]]*?\b(1[012])pt\b/.exec(text.slice(0, start || 2000))?.[1] ?? 10)
  const lists: { kind: ListKind; count: number; options?: string }[] = []
  const floats: { name: string; from: number; bodyFrom: number }[] = []
  // Groups and environments, which end the declarations made in them.
  type Declaration = Extract<VNode, { kind: 'declare' }>
  interface Scope { env?: string; argument?: boolean; base: number; size: number; open: Declaration[] }
  const scopes: Scope[] = [{ base: 1, size: 1, open: [] }]
  const scope = () => scopes[scopes.length - 1]
  const enter = (env?: string, size = scope().size) => void scopes.push({ env, base: size, size, open: [] })
  // Where the next argument of a command that stays in view would start; its braces stay too.
  let argument = -1
  const leave = (at: number) => {
    const closed = scopes.pop()!
    for (const d of closed.open) d.scopeTo = at
    if (closed.argument) argument = at + 1
  }
  const replaceDeclarations = (at: number, which: (d: Declaration) => boolean) => {
    const s = scope()
    for (const d of s.open) if (which(d)) d.scopeTo = at
    s.open = s.open.filter((d) => !which(d))
  }
  const declare = (d: Omit<Declaration, 'kind' | 'scopeTo'>) => {
    const node: Declaration = { kind: 'declare', ...d, scopeTo: n }
    nodes.push(node)
    scope().open.push(node)
  }
  const option = (a: Args): string | undefined => a.options[0] && text.slice(a.options[0].from, a.options[0].to).trim()

  // Every character that can start something; the text between them is skipped at once.
  const special = /[\\{}[$%~\-`']/g
  let i = start
  while (i < n) {
    special.lastIndex = i
    const found = special.exec(text)
    if (!found) break
    i = found.index
    const c = text[i]

    if (c === '%') {
      const to = lineEnd(text, i)
      nodes.push({ kind: 'comment', from: i, to, text: text.slice(i + 1, to) })
      i = to
      continue
    }

    if (c === '{') {
      const bracedAcc = matchBracedLatexAccent(text, i)
      if (bracedAcc) {
        nodes.push({ kind: 'symbol', from: i, to: bracedAcc.end, text: bracedAcc.text })
        i = bracedAcc.end
        continue
      }
      const styled = readDeclarations(text, i, baseSize, doc.colors)
      if (styled?.size) styled.scale = clampSize(styled.size) / clampSize(scope().size)
      const own = i === argument
      if (styled) nodes.push(styled)
      else if (!own) {
        const end = groupEnd(text, i)
        if (end !== -1) nodes.push({ kind: 'styled', from: i, to: end, contentFrom: i + 1, contentTo: end - 1, styles: [] })
      }
      enter(undefined, styled?.size)
      scope().argument = own
      i = styled ? styled.contentFrom : i + 1
      continue
    }

    if (c === '[' && i === argument) {
      const end = groupEnd(text, i, '[', ']')
      if (end !== -1) argument = end
    }

    if (c === '}') {
      if (scopes.length > 1 && scope().env === undefined) leave(i)
      i++
      continue
    }

    if (c === '$') {
      const display = text[i + 1] === '$'
      const open = display ? 2 : 1
      let j = i + open
      while (j < n) {
        if (text[j] === '\\') j += 2
        else if (text[j] === '$') break
        else if (!display && text[j] === '\n' && text[j + 1] === '\n') break
        else j++
      }
      if (j < n && text[j] === '$' && (!display || text[j + 1] === '$')) {
        const to = j + open
        nodes.push({ kind: 'math', display, from: i, to, tex: cleanMath(text.slice(i + open, j)) })
        i = to
      } else i += open
      continue
    }

    if (c === '\\') {
      const next = text[i + 1]
      if (next === '(' || next === '[') {
        const close = next === '(' ? '\\)' : '\\]'
        const e = text.indexOf(close, i + 2)
        if (e !== -1) {
          nodes.push({ kind: 'math', display: next === '[', from: i, to: e + 2, tex: cleanMath(text.slice(i + 2, e)) })
          i = e + 2
        } else i += 2
        continue
      }
      if (next === '\\') {
        // \\, \\*, \\[4pt]: the line ends in the source anyway.
        let to = i + 2
        if (text[to] === '*') to++
        const opt = /^[ \t]*\[[^\]\n]*\]/.exec(text.slice(to, to + 40))
        if (opt) to += opt[0].length
        const more = midLine(text, i, to)
        nodes.push(more ? { kind: 'layout', from: i, to: more, effect: 'break' } : { kind: 'layout', from: i, to })
        if (more) to = more
        i = to
        continue
      }
      const acc = matchLatexAccent(text, i)
      if (acc) {
        nodes.push({ kind: 'symbol', from: i, to: acc.end, text: acc.text })
        i = acc.end
        continue
      }
      const name = /^[A-Za-z@]+\*?/.exec(text.slice(i + 1, i + 40))?.[0]
      if (!name) {
        if (next && next in ESCAPES) {
          if (ESCAPES[next]) nodes.push({ kind: 'symbol', from: i, to: i + 2, text: ESCAPES[next] })
          else nodes.push({ kind: 'layout', from: i, to: i + 2 })
        }
        i += 2
        continue
      }
      const base = name.replace(/\*$/, '')
      const after = i + 1 + name.length

      if (base === 'verb' || base === 'lstinline') {
        const code = readVerb(text, base === 'verb' ? after : after + (/^\s*(?:\[[^\]\n]*\])?/.exec(text.slice(after, after + 200))?.[0].length ?? 0))
        if (code) {
          nodes.push({ kind: 'verb', from: i, to: code.to + 1, contentFrom: code.from, contentTo: code.to })
          i = code.to + 1
          continue
        }
      }
      if (Object.hasOwn(SECTION_LEVEL, base)) {
        const a = readArgs(text, after, 1, 1)
        if (a) {
          nodes.push({ kind: 'section', level: SECTION_LEVEL[base], from: i, to: a.end, contentFrom: a.args[0].from, contentTo: a.args[0].to })
          enter()
          i = a.args[0].from
          continue
        }
      } else if (Object.hasOwn(FORMAT, base)) {
        const a = readArgs(text, after, 1, 0)
        if (a) {
          nodes.push({ kind: 'format', style: FORMAT[base], from: i, to: a.end, contentFrom: a.args[0].from, contentTo: a.args[0].to })
          enter()
          i = a.args[0].from
          continue
        }
      } else if (base === 'footnote' || base === 'caption') {
        const a = readArgs(text, after, 1, 1)
        if (a) {
          nodes.push({ kind: base, from: i, to: a.end, contentFrom: a.args[0].from, contentTo: a.args[0].to })
          enter()
          i = a.args[0].from
          continue
        }
      } else if (base === 'textcolor') {
        const a = readArgs(text, after, 2, 1)
        const color = a && readColor(text.slice(a.args[0].from, a.args[0].to), option(a), doc.colors)
        if (a && color) {
          nodes.push({ kind: 'color', from: i, to: a.end, contentFrom: a.args[1].from, contentTo: a.args[1].to, color })
          enter()
          i = a.args[1].from
          continue
        }
      } else if (base === 'href') {
        const url = readUrl(text, after)
        const a = url && readArgs(text, url.end, 1, 0)
        if (a) {
          const [label] = a.args
          nodes.push({ kind: 'link', from: i, to: a.end, url: text.slice(url.from, url.to).replace(/\\([%#&_~])/g, '$1'), contentFrom: label.from, contentTo: label.to })
          enter()
          i = label.from
          continue
        }
      } else if (base === 'url' || base === 'nolinkurl') {
        const u = readUrl(text, after)
        if (u) {
          nodes.push({ kind: 'link', from: i, to: u.end, url: text.slice(u.from, u.to), contentFrom: u.from, contentTo: u.to })
          i = u.end
          continue
        }
      } else if (REF.has(base) || CITE.has(base)) {
        const a = readArgs(text, after, 1, 2)
        if (a) {
          const keys = text.slice(a.args[0].from, a.args[0].to).split(',').map((k) => k.trim()).filter(Boolean)
          nodes.push({ kind: REF.has(base) ? 'ref' : 'cite', command: base, from: i, to: a.end, keys })
          i = a.end
          continue
        }
      } else if (base === 'label') {
        const a = readArgs(text, after, 1, 0)
        if (a) {
          nodes.push({ kind: 'label', from: i, to: a.end, name: text.slice(a.args[0].from, a.args[0].to).trim() })
          i = a.end
          continue
        }
      } else if (base === 'includegraphics') {
        const a = readArgs(text, after, 1, 2)
        if (a) {
          nodes.push({
            kind: 'graphic',
            from: i,
            to: a.end,
            path: text.slice(a.args[0].from, a.args[0].to).trim(),
            options: a.options.map((o) => text.slice(o.from, o.to)).join(',')
          })
          i = a.end
          continue
        }
      } else if (base === 'maketitle') {
        nodes.push({ kind: 'maketitle', from: i, to: after })
        i = after
        continue
      } else if (base === 'rule') {
        const a = readArgs(text, after, 2, 1)
        if (a) {
          nodes.push({ kind: 'rule', from: i, to: a.end, width: text.slice(a.args[0].from, a.args[0].to).trim(), height: text.slice(a.args[1].from, a.args[1].to).trim() })
          i = a.end
          continue
        }
      } else if (base === 'hrule') {
        nodes.push({ kind: 'rule', from: i, to: after })
        i = after
        continue
      } else if (base === 'input' || base === 'include' || base === 'subfile') {
        const a = readArgs(text, after, 1, 0)
        if (a) {
          nodes.push({
            kind: 'include',
            command: base,
            target: text.slice(a.args[0].from, a.args[0].to).trim(),
            from: i,
            to: a.end
          })
          i = a.end
          continue
        }
      } else if (base === 'title' || base === 'author' || base === 'date') {
        // Title data may also be set after \begin{document}.
        const a = readArgs(text, after, 1, 1)
        if (a) {
          doc[base] = text.slice(a.args[0].from, a.args[0].to).trim()
          doc.copied.push(a.args[0])
        }
      } else if (base === 'item' && lists.length) {
        const list = lists[lists.length - 1]
        list.count++
        let to = after
        let label: string | undefined
        const opt = /^\s*\[/.exec(text.slice(after, after + 20))
        if (opt) {
          const e = groupEnd(text, after + opt[0].length - 1, '[', ']')
          if (e !== -1) {
            label = text.slice(after + opt[0].length, e - 1)
            to = e
          }
        }
        // The marker swallows one following space, so the text starts where the bullet is.
        if (text[to] === ' ') to++
        const level = lists.filter((l) => l.kind === list.kind).length
        nodes.push({ kind: 'item', from: i, to, list: list.kind, index: list.count, depth: lists.length, level, label, marker: listMarker(list.kind, list.options, list.count) })
        i = to
        continue
      } else if (base === 'begin' || base === 'end') {
        const a = readArgs(text, after, 1, 0)
        if (a) {
          const env = text.slice(a.args[0].from, a.args[0].to).trim()
          const envBase = env.replace(/\*$/, '')
          if (base === 'begin') {
            if (MATH_ENVS.has(envBase)) {
              const end = findEnd(text, env, a.end)
              if (end) {
                const body = text.slice(a.end, end.from)
                const tex = envBase === 'equation' || envBase === 'displaymath' || envBase === 'math' || envBase === 'dmath'
                  ? cleanMath(body)
                  : // Multi-line environments render through KaTeX's aligned/gathered equivalents.
                    `\\begin{${envBase === 'gather' ? 'gathered' : 'aligned'}}${cleanMath(body.replace(/^\s*\{[^}]*\}/, ''))}\\end{${envBase === 'gather' ? 'gathered' : 'aligned'}}`
                nodes.push({ kind: 'math', display: envBase !== 'math', from: i, to: end.to, tex })
                i = end.to
                continue
              }
            }
            if (VERBATIM_ENVS.has(envBase)) {
              const end = findEnd(text, env, a.end, true)
              i = end ? end.to : n
              doc.verbatim.push({ from: a.end, to: end ? end.from : n })
              continue
            }
            if (DRAWING_ENVS.has(envBase)) {
              const end = findEnd(text, env, a.end)
              if (end) {
                nodes.push({ kind: 'drawing', name: env, from: i, to: end.to })
                i = end.to
                continue
              }
            }
            if (TABULAR_ENVS.has(env)) {
              // \begin{tabular}{lcr}, \begin{tabular*}{width}{spec}, \begin{tabularx}{width}{spec}
              // The position option may come before or after the width: \begin{tabular*}{\textwidth}[t]{lr}
              const sized = env !== 'tabular' && env !== 'longtable' ? readArgs(text, a.end, 1, 1) : null
              const specArgs = readArgs(text, sized ? sized.end : a.end, 1, 1)
              const bodyFrom = specArgs ? specArgs.end : a.end
              const specArg = specArgs ? specArgs.args[specArgs.args.length - 1] : undefined
              const rawSpec = specArg ? text.slice(specArg.from, specArg.to) : ''
              const colAligns = rawSpec ? parseColumnSpec(rawSpec) : undefined
              const end = findEnd(text, env, bodyFrom)
              if (end) {
                const rows = parseTable(text.slice(bodyFrom, end.from))
                const hasRules = rows.some((r) => r.ruleAbove) || rawSpec.includes('|')
                const width = sized ? text.slice(sized.args[0].from, sized.args[0].to).trim() : undefined
                nodes.push({ kind: 'table', from: i, to: end.to, rows, colAligns, hasRules, width })
                i = end.to
                continue
              }
            }
            if (env === 'document') {
              i = a.end
              continue
            }
            enter(env)
            const isList = LISTS.has(envBase)
            // Theorem-like environments take an optional title: \begin{theorem}[Pythagoras]
            let to = a.end
            let title: string | undefined
            const setup = ENV_ARGS[envBase]
            // Lists, \begin{minipage}[t]{5cm} and the like: options and lengths are not printed.
            for (let k = 0; k < (setup === undefined ? 1 : 3) && text[to] === '['; k++) {
              const e = groupEnd(text, to, '[', ']')
              if (e === -1) break
              if (setup === undefined) title = text.slice(to + 1, e - 1)
              to = e
            }
            const args = setup ? readArgs(text, to, setup, 0) : null
            if (args) to = args.end
            if (TITLE_ENVS.has(envBase)) {
              title = undefined
              const t = text[to] === '{' ? readArgs(text, to, 1, 0) : null
              if (t) {
                title = text.slice(t.args[0].from, t.args[0].to)
                to = t.end
              }
            }
            if (isList) {
              lists.push({ kind: envBase as ListKind, count: 0, options: title })
              title = undefined
            }
            if (FLOAT_ENVS.has(env)) {
              floats.push({ name: env, from: i, bodyFrom: to })
              title = undefined
            }
            nodes.push({ kind: 'begin', name: env, from: i, to, title, list: isList })
            i = to
            const recipient = env === 'letter' ? readArgs(text, to, 1, 0) : null
            if (recipient) {
              nodes.push({ kind: 'letter', part: 'to', from: recipient.args[0].from - 1, to: recipient.end, contentFrom: recipient.args[0].from, contentTo: recipient.args[0].to })
              enter()
              i = recipient.args[0].from
            }
            continue
          } else {
            if (env === 'document') {
              nodes.push({ kind: 'end', name: env, from: i, to: a.end })
              i = a.end
              continue
            }
            const isList = LISTS.has(envBase)
            if (isList) lists.pop()
            const at = scopes.findLastIndex((s) => s.env === env)
            while (at > 0 && scopes.length > at) leave(i)
            const fl = floats.length && floats[floats.length - 1].name === env ? floats.pop() : undefined
            if (fl) nodes.push({ kind: 'float', name: env, from: fl.from, to: a.end, bodyFrom: fl.bodyFrom, bodyTo: i })
            nodes.push({ kind: 'end', name: env, from: i, to: a.end, list: isList })
            i = a.end
            continue
          }
        }
      } else if (base === 'newcommand' || base === 'renewcommand' || base === 'providecommand' || base === 'def') {
        const m = DEFINITION.exec(text.slice(i, i + 200))
        const end = m && m.index === 0 ? define(text.slice(i), m, doc) : -1
        if (end !== -1) {
          nodes.push({ kind: 'layout', from: i, to: i + end })
          i += end
          continue
        }
      } else if (Object.hasOwn(doc.commands, base)) {
        const command = doc.commands[base]
        const a = readArgs(text, after, command.args - (command.optional === undefined ? 0 : 1), command.optional === undefined ? 0 : 1)
        const heading = a && ownHeading(base, command, doc.colors)
        if (heading) {
          nodes.push({ kind: 'section', from: i, to: a.end, contentFrom: a.args[0].from, contentTo: a.args[0].to, ...heading })
          enter()
          i = a.args[0].from
          continue
        }
        if (a) {
          const args = a.args.map((r) => text.slice(r.from, r.to))
          if (command.optional !== undefined) args.unshift(option(a) ?? command.optional)
          // White space after a command without arguments belongs to the text.
          const to = command.args ? a.end : after + (text.startsWith('{}', after) ? 2 : 0)
          if (printsNothing(command)) {
            nodes.push({ kind: 'layout', from: i, to })
            for (const m of command.body.matchAll(/\\(begin|end)\s*\{(\w+)\}(?:\s*\[((?:[^\]{}]|\{[^{}]*\})*)\])?/g)) {
              if (m[1] === 'begin') lists.push({ kind: m[2] as ListKind, count: 0, options: m[3] })
              else lists.pop()
            }
          } else {
            const list = lists[lists.length - 1]
            const item = list !== undefined && /\\item(?![A-Za-z])/.test(command.body)
            if (item) list.count++
            nodes.push({ kind: 'macro', name: base, from: i, to, args, marker: item ? listMarker(list.kind, list.options, list.count) : undefined })
          }
          i = to
          continue
        }
      } else if (LETTER_PARTS.has(base)) {
        const a = readArgs(text, after, 1, 0)
        if (a) {
          nodes.push({ kind: 'letter', part: base, from: i, to: a.end, contentFrom: a.args[0].from, contentTo: a.args[0].to })
          enter()
          i = a.args[0].from
          continue
        }
      } else if (Object.hasOwn(CONTENTS, base)) {
        const a = readArgs(text, after, CONTENTS[base], 1)
        const detail = a && (CONTENTS[base] ? text.slice(a.args[0].from, a.args[0].to).trim() : /title\s*=\s*\{?([^},]*)/.exec(option(a) ?? '')?.[1])
        // Without arguments the command ends at its name, not after the space that follows.
        const to = a && (CONTENTS[base] || a.options.length) ? a.end : after
        if (a) {
          nodes.push({ kind: 'contents', name: base, detail: detail || undefined, from: i, to })
          i = to
          continue
        }
      } else if (Object.hasOwn(SIZES, base) || base === 'normalsize' || base === 'fontsize') {
        const a = base === 'fontsize' ? readArgs(text, after, 2, 0) : null
        const pt = a ? parseFloat(text.slice(a.args[0].from, a.args[0].to)) : 0
        const size = base === 'fontsize' ? pt / baseSize : (SIZES[base] ?? 1)
        if (size > 0) {
          const to = declarationEnd(text, a ? a.end : after)
          replaceDeclarations(i, (d) => d.scale !== undefined)
          declare({ name: base, from: i, to, scale: clampSize(size) / clampSize(scope().base) })
          scope().size = size
          i = to
          continue
        }
      } else if (Object.hasOwn(DECLARATIONS, base) && !Object.hasOwn(ALIGNMENTS, base) && base !== 'selectfont') {
        const to = declarationEnd(text, after)
        const ends = RESETS[base]
        if (ends) replaceDeclarations(i, (d) => d.style !== undefined && ends.includes(d.style))
        const style = DECLARATIONS[base] ?? undefined
        if (style) declare({ name: base, from: i, to, style })
        else nodes.push({ kind: 'layout', from: i, to })
        i = to
        continue
      } else if (base === 'color') {
        const a = readArgs(text, after, 1, 1)
        const color = a && readColor(text.slice(a.args[0].from, a.args[0].to), option(a), doc.colors)
        if (a && color) {
          const to = declarationEnd(text, a.end)
          replaceDeclarations(i, (d) => d.color !== undefined)
          declare({ name: base, from: i, to, color })
          i = to
          continue
        }
      } else if (LENGTH.test(text.slice(i, i + 60))) {
        const m = LENGTH.exec(text.slice(i, i + 60))!
        const group = groupEnd(text, i + m[0].length)
        const to = group === -1 ? i + m[0].length : group
        nodes.push({ kind: 'layout', from: i, to })
        i = to
        continue
      } else if (Object.hasOwn(SYMBOLS, base) || base === 'today') {
        // \LaTeX{} and \LaTeX\ both end the macro.
        let to = after
        if (text.startsWith('{}', to)) to += 2
        nodes.push({ kind: 'symbol', from: i, to, text: base === 'today' ? today(doc.locale) : SYMBOLS[base] })
        i = to
        continue
      } else if (Object.hasOwn(LAYOUT, base)) {
        const a = LAYOUT[base] ? readArgs(text, after, LAYOUT[base], 1) : null
        let to = a ? a.end : after
        if (!LAYOUT[base] && text.startsWith('{}', to)) to += 2
        if (!LAYOUT[base] || a) {
          // \hfill before any text on its line pushes the line to the right margin.
          const lineStart = text.lastIndexOf('\n', i - 1) + 1
          const tex = base === 'hspace' && a ? text.slice(a.args[0].from, a.args[0].to).trim() : ''
          const fill = FILLS.has(base) || /^\\(?:fill|stretch)/.test(tex)
          const width = cssLength(tex)
          let effect: LayoutEffect | undefined
          if (PAGE_BREAKS.has(base)) effect = 'pagebreak'
          else if (Object.hasOwn(ALIGNMENTS, base)) effect = `align-${ALIGNMENTS[base]}`
          else if (fill) effect = text.slice(lineStart, i).trim() === '' ? 'right' : midLine(text, i, to) ? 'fill' : undefined
          else if (width) effect = 'space'
          else if (LINE_BREAKS.has(base)) {
            const more = midLine(text, i, to)
            if (more) (effect = 'break'), (to = more)
          }
          nodes.push(effect === 'space' ? { kind: 'layout', from: i, to, effect, width: width as string } : { kind: 'layout', from: i, to, effect })
          i = to
          continue
        }
      }
      doc.unknown.push({ from: i, to: after })
      argument = after + /^[ \t]*/.exec(text.slice(after, after + 20))![0].length
      i = after
      continue
    }

    if (c === '~') {
      nodes.push({ kind: 'symbol', from: i, to: i + 1, text: ' ' })
    } else if (c === '-' && text[i + 1] === '-') {
      const em = text[i + 2] === '-'
      nodes.push({ kind: 'symbol', from: i, to: i + (em ? 3 : 2), text: em ? '—' : '–' })
      i += em ? 3 : 2
      continue
    } else if ((c === '`' && text[i + 1] === '`') || (c === "'" && text[i + 1] === "'")) {
      nodes.push({ kind: 'symbol', from: i, to: i + 2, text: c === '`' ? '“' : '”' })
      i += 2
      continue
    }
    i++
  }

  while (scopes.length) leave(n)
  const indent = /^[ \t]+/gm
  indent.lastIndex = start
  for (let m = indent.exec(text); m; m = indent.exec(text)) doc.indents.push({ from: m.index, to: m.index + m[0].length })

  // Floats are emitted when they close; keep the list in document order.
  nodes.sort((a, b) => a.from - b.from || b.to - a.to)
  const open: Extract<VNode, { kind: 'begin' | 'end' }>[] = []
  for (const node of nodes) {
    if (node.kind === 'begin') open.push(node)
    else if (node.kind === 'end' && node.name !== 'document') {
      const at = open.findLastIndex((b) => b.name === node.name)
      if (at === -1) node.stray = true
      else for (const b of open.splice(at).slice(1)) b.stray = true
    }
  }
  for (const b of open) b.stray = true
  return doc
}
