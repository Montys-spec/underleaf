import type { CitationSymbol } from './types.ts'

/** Removes a `%` comment from a line, keeping escaped `\%`. */
export function stripComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') i++
    else if (line[i] === '%') return line.slice(0, i)
  }
  return line
}

export function findLabels(text: string): { name: string; line: number }[] {
  const out: { name: string; line: number }[] = []
  text.split('\n').forEach((raw, i) => {
    const line = stripComment(raw)
    for (const m of line.matchAll(/\\label\s*\{([^}]+)\}/g)) out.push({ name: m[1].trim(), line: i + 1 })
  })
  return out
}

export interface OutlineItem {
  /** 0 = part, 1 = chapter, 2 = section, ... 6 = subparagraph. */
  level: number
  title: string
  line: number
}

export type StructureEvent =
  | { kind: 'section'; level: number; title: string; line: number }
  | { kind: 'include'; target: string; line: number; cmd: 'input' | 'include' | 'subfile' }

const SECTION_LEVEL: Record<string, number> = {
  part: 0,
  chapter: 1,
  section: 2,
  subsection: 3,
  subsubsection: 4,
  paragraph: 5,
  subparagraph: 6,
  frametitle: 3
}

/** Reads one balanced `{...}` group starting at `start` (which must be `{`). */
function readGroup(text: string, start: number): { value: string; end: number } | null {
  if (text[start] !== '{') return null
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') {
      i++
      continue
    }
    if (c === '{') depth++
    else if (c === '}' && --depth === 0) return { value: text.slice(start + 1, i), end: i + 1 }
  }
  return null
}

/** Reads a BibTeX `"..."` value respecting `\"` escapes and nested `{...}` groups. */
function readBibQuoted(text: string, start: number): string {
  let depth = 0
  let out = ''
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') {
      const next = text[i + 1]
      if (next === '"' && depth === 0) {
        out += '"'
        i++
        continue
      }
      out += c + (next ?? '')
      i++
      continue
    }
    if (c === '{') {
      depth++
      out += c
    } else if (c === '}') {
      if (depth > 0) depth--
      out += c
    } else if (c === '"' && depth === 0) {
      return out
    } else {
      out += c
    }
  }
  return out
}

/** Turns LaTeX markup in a heading into readable text, e.g. `\textbf{Bold} title` → `Bold title`. */
export function plainTitle(tex: string): string {
  return tex
    .replace(/\\(?:label|index|footnote)\s*\{[^}]*\}/g, '')
    .replace(/\\[a-zA-Z@]+\*?\s*(?:\[[^\]]*\])?/g, '')
    .replace(/[{}]/g, '')
    .replace(/~/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function findOutline(text: string): OutlineItem[] {
  const items: OutlineItem[] = []
  for (const ev of findStructureEvents(text)) {
    if (ev.kind === 'section') items.push({ level: ev.level, title: ev.title, line: ev.line })
  }
  return items
}

/** Finds section headings and `\input`/`\include`/`\subfile` directives in document order. */
export function findStructureEvents(text: string): StructureEvent[] {
  const events: StructureEvent[] = []
  const lines = text.split('\n')
  const re =
    /\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph|frametitle)\*?\s*(\[[^\]]*\])?\s*\{|\\(input|include|subfile)\s*\{([^}]+)\}/g
  lines.forEach((raw, i) => {
    const line = stripComment(raw)
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(line))) {
      if (m[1]) {
        // Titles may span lines, so read the group from the rest of the document.
        const rest = [line.slice(m.index + m[0].length - 1), ...lines.slice(i + 1, i + 6)].join('\n')
        const group = readGroup(rest, 0)
        const title = plainTitle(group ? group.value : rest.slice(1, 80))
        events.push({ kind: 'section', level: SECTION_LEVEL[m[1]], title: title || '(untitled)', line: i + 1 })
      } else if (m[3] && m[4]) {
        events.push({ kind: 'include', cmd: m[3] as 'input' | 'include' | 'subfile', target: m[4].trim(), line: i + 1 })
      }
    }
  })
  return events
}

/** Extracts entry keys and a few display fields from a BibTeX/BibLaTeX file. */
export function parseBibEntries(text: string): CitationSymbol[] {
  const out: CitationSymbol[] = []
  const re = /(?:^|\n)[ \t]*@([a-zA-Z]+)\s*[{(]\s*([^,\s]+)\s*,/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const type = m[1].toLowerCase()
    if (type === 'comment' || type === 'string' || type === 'preamble') continue
    const body = text.slice(m.index + m[0].length, nextEntryStart(text, re.lastIndex))
    out.push({
      key: m[2],
      type,
      title: field(body, 'title'),
      author: field(body, 'author'),
      year: field(body, 'year') ?? field(body, 'date')?.slice(0, 4)
    })
  }
  return out
}

function nextEntryStart(text: string, from: number): number {
  const m = /\r?\n[ \t]*@[a-zA-Z]/.exec(text.slice(from))
  return m ? from + m.index : text.length
}

function field(body: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|[,\\s])${name}\\s*=\\s*`, 'i').exec(body)
  if (!m) return undefined
  const start = m.index + m[0].length
  let value: string
  if (body[start] === '{') value = readGroup(body, start)?.value ?? ''
  else if (body[start] === '"') value = readBibQuoted(body, start)
  else value = /^[^,}\n]*/.exec(body.slice(start))![0]
  return value.replace(/[{}]/g, '').replace(/\s+/g, ' ').trim() || undefined
}

export interface CompileHints {
  /** `% !TEX root = ...` or `\documentclass[root]{subfiles}`, relative to the file's folder. */
  root?: string
  /** `% !TEX program = ...` */
  engine?: 'pdflatex' | 'xelatex' | 'lualatex'
  /** Loads fontspec, unicode-math or polyglossia, which pdfLaTeX cannot run. */
  needsUnicodeEngine?: boolean
  /** True when the file is a complete document (it has \documentclass and is not a subfile). */
  standalone: boolean
  /** True when the file uses `\documentclass[...]{subfiles}`. */
  subfile?: boolean
}

/** Reads how a .tex file wants to be compiled: magic comments, its own \documentclass, engine-only packages. */
export function compileHints(text: string): CompileHints {
  const head = text.slice(0, 20000)
  const hints: CompileHints = { standalone: false }
  const root = /^\s*%\s*!\s*TEX\s+root\s*=\s*(.+?)\s*$/im.exec(head)?.[1]
  if (root) hints.root = root
  const program = /^\s*%\s*!\s*TEX\s+(?:TS-)?program\s*=\s*(\w+)/im.exec(head)?.[1].toLowerCase()
  if (program === 'pdflatex' || program === 'xelatex' || program === 'lualatex') hints.engine = program
  const code = head.split('\n').map(stripComment).join('\n')
  const subfileMatch = /\\documentclass\s*\[\s*([^\]]+?)\s*\]\s*\{subfiles\}/.exec(code)
  if (subfileMatch) {
    hints.subfile = true
    if (!hints.root) hints.root = subfileMatch[1].trim()
  } else {
    hints.standalone = /\\documentclass\b/.test(code)
  }
  if (/\\usepackage\s*(?:\[[^\]]*\])?\s*\{[^}]*\b(?:fontspec|unicode-math|polyglossia)\b/.test(code)) hints.needsUnicodeEngine = true
  return hints
}

const BABEL_LANG: Record<string, string> = {
  english: 'en', american: 'en', usenglish: 'en', british: 'en_GB', ukenglish: 'en_GB', canadian: 'en_CA',
  australian: 'en_AU', newzealand: 'en_NZ', german: 'de', ngerman: 'de', austrian: 'de', naustrian: 'de',
  swissgerman: 'de', nswissgerman: 'de', french: 'fr', francais: 'fr', acadian: 'fr', spanish: 'es',
  italian: 'it', dutch: 'nl', portuguese: 'pt_PT', portuges: 'pt_PT', brazilian: 'pt_BR', brazil: 'pt_BR',
  swedish: 'sv', danish: 'da', norsk: 'nb', norwegian: 'nb', nynorsk: 'nn', finnish: 'fi', polish: 'pl',
  czech: 'cs', russian: 'ru', ukrainian: 'uk', turkish: 'tr', greek: 'el', hungarian: 'hu', magyar: 'hu',
  romanian: 'ro', slovene: 'sl', icelandic: 'is', irish: 'ga', lithuanian: 'lt', bulgarian: 'bg'
}

/**
 * The main language the document declares through babel or polyglossia, as a macOS
 * spell-checker code ("en_GB", "de"), or null when it declares none.
 */
export function documentLanguage(text: string): string | null {
  const end = text.search(/\\begin\s*\{document\}/)
  const pre = (end === -1 ? text.slice(0, 20000) : text.slice(0, end)).split('\n').map(stripComment).join('\n')
  const poly = /\\set(?:default|main)language\s*(?:\[[^\]]*\])?\s*\{\s*(\w+)\s*\}/.exec(pre)?.[1]
  if (poly) return BABEL_LANG[poly.toLowerCase()] ?? null
  const babel = /\\usepackage\s*\[([^\]]*)\]\s*\{babel\}/.exec(pre)?.[1]
  if (!babel) return null
  const options = babel.split(',').map((o) => o.trim())
  // babel's main language is main=..., otherwise the last language option.
  const main = options.find((o) => o.startsWith('main='))?.slice(5).trim()
  const langs = options.filter((o) => !o.includes('=') && o.toLowerCase() in BABEL_LANG)
  const pick = main ?? langs[langs.length - 1]
  return pick ? (BABEL_LANG[pick.toLowerCase()] ?? null) : null
}

export interface PreambleSlice {
  macros: Record<string, string>
  graphicsPaths: string[]
  language: string | null
  needsUnicodeEngine: boolean
  inputs: string[]
}

/**
 * Extracts macros, graphicspath, language, unicode engine requirements, and `\input`
 * files from a file's preamble (everything before `\begin{document}`, or the whole file
 * for preamble-only `.tex`/`.sty` files).
 */
export function extractPreambleInfo(text: string): PreambleSlice {
  const docBegin = text.search(/\\begin\s*\{document\}/)
  const rawPre = docBegin === -1 ? text : text.slice(0, docBegin)
  const pre = rawPre.split('\n').map(stripComment).join('\n')

  const macros: Record<string, string> = {}
  const macroRe = /\\(?:(?:re|provide)?newcommand)\*?\s*\{?\s*(\\[A-Za-z@]+)\s*\}?\s*(?:\[(\d)\])?\s*(?:\[[^\]]*\])?\s*\{|\\def\s*(\\[A-Za-z@]+)\s*\{/g
  let m: RegExpExecArray | null
  while ((m = macroRe.exec(pre))) {
    const start = m.index + m[0].length - 1
    const g = readGroup(pre, start)
    if (!g) continue
    macros[m[1] ?? m[3]] = g.value
  }
  const opRe = /\\DeclareMathOperator(\*?)\s*\{\s*(\\[A-Za-z]+)\s*\}\s*\{([^}]*)\}/g
  while ((m = opRe.exec(pre))) {
    macros[m[2]] = m[1] ? `\\operatorname*{${m[3]}}` : `\\operatorname{${m[3]}}`
  }

  const graphicsPaths: string[] = []
  const gp = /\\graphicspath\s*\{((?:\s*\{[^}]*\}\s*)*)\}/.exec(pre)
  if (gp) {
    for (const g of gp[1].matchAll(/\{([^}]*)\}/g)) graphicsPaths.push(g[1])
  }

  const inputs: string[] = []
  const incRe = /\\(?:input|include)\s*\{([^}]+)\}/g
  while ((m = incRe.exec(pre))) inputs.push(m[1].trim())

  const needsUnicodeEngine = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\b(?:fontspec|unicode-math|polyglossia)\b/.test(pre)
  const language = documentLanguage(rawPre)

  return { macros, graphicsPaths, language, needsUnicodeEngine, inputs }
}

const FOLD_SECTION_LEVEL: Record<string, number> = {
  part: 0,
  chapter: 1,
  section: 2,
  subsection: 3,
  subsubsection: 4,
  paragraph: 5
}
const FOLD_SECTION_RE = /^\s*\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(?:\[[^\]]*\])?\s*\{/
const FOLD_BEGIN_RE = /\\begin\{([^}]+)\}/

/**
 * Computes the 0-based last line included in a LaTeX fold starting at `startLine`,
 * or null if the line is not foldable (or has no body lines to fold).
 */
export function findLatexFoldEndLine(
  lineCount: number,
  getLine: (index: number) => string,
  startLine: number
): number | null {
  if (startLine < 0 || startLine >= lineCount) return null
  const code = stripComment(getLine(startLine))

  // 1. Fold \begin{env}...\end{env}
  const beginMatch = FOLD_BEGIN_RE.exec(code)
  if (beginMatch) {
    const envName = beginMatch[1]
    const escaped = envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const tokenRe = new RegExp(`\\\\(begin|end)\\{${escaped}\\}`, 'g')
    let depth = 0
    for (let ln = startLine; ln < lineCount; ln++) {
      const c = ln === startLine ? code : stripComment(getLine(ln))
      // Start scanning at beginMatch.index on the opening line so `\end{x} \begin{x}` counts depth accurately.
      tokenRe.lastIndex = ln === startLine ? beginMatch.index : 0
      let m: RegExpExecArray | null
      while ((m = tokenRe.exec(c))) {
        if (m[1] === 'begin') depth++
        else if (--depth === 0) {
          // Reject single-line or 2-line empty environments (nothing between begin and end lines).
          if (ln <= startLine + 1) return null
          return ln - 1
        }
      }
    }
    return null
  }

  // 2. Fold sectioning commands up to the next section of equal or higher level or \end{document}
  const secMatch = FOLD_SECTION_RE.exec(code)
  if (secMatch) {
    const level = FOLD_SECTION_LEVEL[secMatch[1]]
    let endLine = lineCount - 1
    for (let ln = startLine + 1; ln < lineCount; ln++) {
      const c = stripComment(getLine(ln))
      if (/^\s*\\end\{document\}/.test(c)) {
        endLine = ln - 1
        break
      }
      const nextSec = FOLD_SECTION_RE.exec(c)
      if (nextSec && FOLD_SECTION_LEVEL[nextSec[1]] <= level) {
        endLine = ln - 1
        break
      }
    }
    while (endLine > startLine && getLine(endLine).trim() === '') endLine--
    return endLine > startLine ? endLine : null
  }

  return null
}
