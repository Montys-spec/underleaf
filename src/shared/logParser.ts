import { explainLogEntry, undefinedCommand } from './logHints.ts'
import type { LogEntry } from './types.ts'

/** Something the log does not say where to find, but that can be looked up in the project's files. */
export type LogSearch =
  /** The start of an argument whose `{` or `[` is never closed, as TeX prints it. */
  | { kind: 'unclosed'; text: string; command?: string; files: string[] }
  | { kind: 'unclosed-environment'; name: string; files: string[] }
  | { kind: 'character'; characters: string[]; files: string[] }
  /** The command that names a bibliography file which does not exist. */
  | { kind: 'bibliography'; name: string }
  /** The command that loads a package or class which is not installed. TeX stops a line or more later. */
  | { kind: 'package'; name: string; files: string[] }
  /** A line of some .bib file; Biber only reports the name of its own temporary copy. */
  | { kind: 'bib-line'; line: number; token?: string; hash?: string }

/** A log entry that may still need `locateLogEntries` to find its place in the project. */
export interface ParsedLogEntry extends LogEntry {
  search?: LogSearch
}

export interface ParseOptions {
  /** Absolute project root, without trailing slash. */
  root: string
  /** Directory of the main file relative to the root ('' for the root itself). */
  mainDir: string
}

// Files that TeX opens appear as `(path` or `("path with spaces"` in the log and close with `)`.
const QUOTED_FILE_OPEN = /^"([^"\n()]+)"/
const FILE_OPEN = /^(?:\.{1,2}\/|\/)?[^\s()"]*\.[A-Za-z0-9]{1,8}/
// Newer TeX versions leave the quotes out: `(./my thesis.tex`. Such a name starts with a folder.
const SPACED_FILE_OPEN = /^(?:[^\s()"]*\/)[^"\n]*?\.(?:tex|sty|cls|cfg|def|aux|bbl|toc|ltx|out|lof|lot|nav|snm|tikz|pgf|ind|gls|acr)(?=$|[\s()[\]{}<>])/i
const FILE_LINE_ERROR = /^(?:"([^"\n]+\.[A-Za-z0-9]+)"|((?:\.{1,2}\/|\/)?[^:\n]*\.[A-Za-z0-9]+)):(\d+): (.*)$/
const WARNING = /^(?:LaTeX|Package [^\s]+|Class [^\s]+|pdfTeX|LuaTeX|XeTeX|xdvipdfmx|dvipdfmx|LaTeX Font) Warning: (.*)$/i
const XDVIPDFMX_LINE = /^xdvipdfmx:(warning|fatal):\s*(.*)$/i
const BAD_BOX = /^((?:Over|Under)full \\[hv]box .*?)(?: in paragraph| in alignment| detected| has occurred while \\output is active)?(?: at lines? (\d+)(?:--\d+)?)?$/
const MISSING_CHARACTER = /^Missing character: There is no (.+?)(?: \([^)]*\))? in font (.+?)!$/
// Invisible characters (joiners, variation selectors) that fonts rarely contain and nobody misses.
const INVISIBLE = /^[\u200b-\u200f\u2060\ufe00-\ufe0f\ufeff]$/
const RUNAWAY = /^Runaway (?:argument|definition|preamble|text)\?$/
const INPUT_LINE = /on input line (\d+)/
const CONTEXT_LINE = /^l\.(\d+) ?(.*)$/

type StackEntry = string | null | undefined

/**
 * Parses a TeX log into structured entries. Expects logs written with a large
 * `max_print_line`, but tolerates normal 79-column wrapping reasonably well.
 */
export function parseLatexLog(log: string, opts: ParseOptions): ParsedLogEntry[] {
  const lines = log.split(/\r?\n/)
  // undefined: a plain parenthesis; null: a file outside the project; string: project file.
  const stack: StackEntry[] = []
  const entries: ParsedLogEntry[] = []
  const opened = new Set<string>()
  const missing = new Map<string, { entry: ParsedLogEntry; characters: Set<string> }>()
  let runaway: string | undefined

  const addError = (text: string, file: string | undefined, line: number | undefined, start: number): number => {
    const { continuation, context, line: contextLine, consumed } = readErrorContext(lines, start, text)
    const entry: ParsedLogEntry = {
      level: 'error',
      message: cleanMessage([text, ...continuation].join(' ')),
      file,
      line: line || contextLine,
      context
    }
    if (runaway !== undefined) describeRunaway(entry, runaway, [...opened])
    runaway = undefined
    entries.push(entry)
    return consumed
  }

  const currentFile = (): string | undefined => {
    for (let i = stack.length - 1; i >= 0; i--) {
      const e = stack[i]
      if (typeof e === 'string') return e
    }
    return undefined
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]

    const fle = FILE_LINE_ERROR.exec(line)
    if (fle) {
      const rawPath = (fle[1] ?? fle[2]).trim()
      if (looksLikeTexSource(rawPath)) {
        i += 1 + addError(fle[4], toProjectPath(rawPath, opts) ?? currentFile(), Number(fle[3]), i + 1)
        continue
      }
    }

    if (line.startsWith('! ')) {
      i += 1 + addError(line.slice(2), currentFile(), undefined, i + 1)
      continue
    }

    if (RUNAWAY.test(line)) {
      runaway = lines[i + 1] ?? ''
      i += 2
      continue
    }

    const glyph = MISSING_CHARACTER.exec(line)
    if (glyph) {
      const [, character, font] = glyph
      // TikZ typesets into "nullfont" on purpose.
      if (font !== 'nullfont' && !INVISIBLE.test(character)) {
        const known = missing.get(font)
        if (known) known.characters.add(character)
        else {
          const entry: ParsedLogEntry = { level: 'warning', message: '', file: currentFile() }
          missing.set(font, { entry, characters: new Set([character]) })
          entries.push(entry)
        }
      }
      i++
      continue
    }

    const xdv = XDVIPDFMX_LINE.exec(line)
    if (xdv) {
      entries.push({
        level: xdv[1].toLowerCase() === 'fatal' ? 'error' : 'warning',
        message: cleanMessage(`xdvipdfmx: ${xdv[2]}`),
        file: currentFile()
      })
      i++
      continue
    }

    const warn = WARNING.exec(line)
    if (warn) {
      // Continuation lines are indented to align with the message, or start with `(pkg)`.
      let message = warn[1]
      let j = i + 1
      while (j < lines.length && lines[j].trim() !== '' && /^(\([^)]*\)| {4,})/.test(lines[j])) {
        message += ' ' + lines[j].replace(/^\([^)]*\)/, '').trim()
        j++
      }
      const lineMatch = INPUT_LINE.exec(message)
      entries.push({
        level: 'warning',
        message: cleanMessage(message.replace(/\s*on input line \d+\.?$/, '.')),
        file: currentFile(),
        line: lineMatch ? Number(lineMatch[1]) : undefined
      })
      i = j
      continue
    }

    const box = BAD_BOX.exec(line)
    if (box) {
      entries.push({
        level: 'typesetting',
        message: box[1],
        file: currentFile(),
        line: box[2] ? Number(box[2]) : undefined
      })
      i++
      continue
    }

    scanParens(line, stack, opts, opened)
    i++
  }

  for (const [font, { entry, characters }] of missing) {
    const list = [...characters]
    const shown = list.slice(0, 12).join(' ') + (list.length > 12 ? ' …' : '')
    entry.message = `Missing character: There is no ${shown} in font ${fontName(font)}.`
    entry.search = { kind: 'character', characters: list, files: [...opened] }
  }
  for (const e of entries) {
    const name = /^LaTeX Error: File `([^']+)\.(?:sty|cls)' not found/.exec(e.message)?.[1]
    if (name && e.file) e.search = { kind: 'package', name, files: [e.file] }
  }
  return withHints(dedupe(hideFollowUps(entries, opts)))
}

/** `[lmroman10-regular]:mapping=tex-text;` → `lmroman10-regular` */
function fontName(font: string): string {
  return font.replace(/^"|"$/g, '').replace(/^\[([^\]]+)\].*$/, '$1').replace(/[:/].*$/, '') || font
}

/** Says what TeX was still reading when the file ended: usually an argument without its closing brace. */
function describeRunaway(entry: ParsedLogEntry, runaway: string, files: string[]): void {
  const text = runaway.replace(/\\ETC\.$/, '').trim()
  const command = /(?:scanning use of|before) (\\[^\s.]+)/.exec(entry.message)?.[1]
  const verbatim = /^\\@(s?)xverbatim$/.exec(command ?? '')
  if (verbatim) {
    entry.search = { kind: 'unclosed-environment', name: verbatim[1] ? 'verbatim*' : 'verbatim', files }
  } else if (/^[{[]/.test(text)) {
    entry.search = { kind: 'unclosed', text, command: command?.includes('@') ? undefined : command, files }
    entry.context = text
  }
}

const EMERGENCY = /^Emergency stop\b/
const FATAL = /^==> Fatal error occurred/

/** Drops the messages TeX prints while giving up when an earlier error already says why. */
function hideFollowUps(entries: ParsedLogEntry[], opts: ParseOptions): ParsedLogEntry[] {
  const out: ParsedLogEntry[] = []
  let cause: ParsedLogEntry | undefined
  let stopped = false
  for (const e of entries) {
    if (e.level === 'error' && EMERGENCY.test(e.message)) {
      stopped = true
      const noEnd = /no legal \\end found/.test(e.context ?? '')
      if (cause && (!noEnd || /^(?:File ended while|LaTeX Error: Missing \\begin\{document\})/.test(cause.message))) {
        // "File not found" has no line of its own, but the stop right after it does.
        if (!cause.line && e.line && (!cause.file || cause.file === e.file)) Object.assign(cause, { file: e.file, line: e.line })
        continue
      }
      if (noEnd) {
        e.message = 'Emergency stop: no legal \\end found.'
        const main = /^<\*> (.+)$/m.exec(e.context ?? '')?.[1].trim().replace(/^"|"$/g, '')
        if (main) e.file = toProjectPath(main, opts) ?? e.file
        e.line = undefined
      }
    } else if (e.level === 'error' && FATAL.test(e.message)) {
      if (cause || stopped) continue
    } else if (e.level === 'error') {
      if (followsFrom(e, out)) continue
      cause = e
      // A missing image is reported as a warning first and then again as an error.
      const name = /File `([^']+)' not found/.exec(e.message)?.[1]
      const twin = out[out.length - 1]
      if (name && twin?.level === 'warning' && twin.file === e.file && twin.message === `File \`${name}' not found.`) out.pop()
    }
    out.push(e)
  }
  return out
}

/** True for errors that only exist because of an earlier one on the same line. */
function followsFrom(e: ParsedLogEntry, before: ParsedLogEntry[]): boolean {
  const same = (test: (message: string) => boolean) => before.some((b) => b.file === e.file && test(b.message))
  if (/^Font .* not loadable/.test(e.message)) {
    return same((m) => /^Package fontspec Error: The font .* cannot be found/.test(m))
  }
  const stray = /\\begin\{document\}(?: on input line \d+)? ended by \\end\{([^}]+)\}/.exec(e.message)?.[1]
  return stray !== undefined && same((m) => m.startsWith(`LaTeX Error: Environment ${stray} undefined`))
}

function withHints(entries: ParsedLogEntry[]): ParsedLogEntry[] {
  for (const e of entries) {
    const hint = explainLogEntry(e)
    if (hint) e.hint = hint
  }
  return entries
}

/** Surface problems that never reach the TeX log: missing files, BibTeX, Biber and xdvipdfmx messages. */
export function latexmkEntries(output: string, opts?: ParseOptions): ParsedLogEntry[] {
  const entries: ParsedLogEntry[] = []
  /** Inside latexmk's list of .bib files that do not exist. */
  let missingBibs = false
  const resolveFile = (p: string | undefined): string | undefined => {
    if (!p) return undefined
    const cleaned = p.trim().replace(/^['"]|['"]$/g, '')
    if (!opts) return cleaned
    return toProjectPath(cleaned, opts) ?? (cleaned.includes('/') ? undefined : cleaned)
  }

  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim()
    let m: RegExpExecArray | null
    if (missingBibs && /^\s+\S/.test(raw)) {
      const name = line.split('/').pop() ?? line
      entries.push({ level: 'error', message: `Bibliography file '${line}' was not found.`, search: { kind: 'bibliography', name } })
      continue
    }
    missingBibs = /^but the following didn't:$/.test(line)
    // Said about files such as main.toc that a later pass creates; TeX itself reports the real cases.
    if (/^Latexmk: Missing input file .* message in \.log file/.test(line)) continue
    if ((m = /^Latexmk: (.*(?:[Mm]issing input file|[Cc]ould not find|not found|gave an error|[Ff]ailure).*)$/.exec(line))) {
      entries.push({ level: 'error', message: m[1] })
    } else if ((m = /^(?:I couldn't open .*|I found no .*)$/.exec(line))) {
      entries.push({ level: 'error', message: `BibTeX: ${m[0]}` })
    } else if ((m = /^(.*?)---line (\d+) of file (.+)$/.exec(line))) {
      const msg = m[1].trim() || 'Syntax error'
      entries.push({
        level: 'error',
        message: `BibTeX: ${msg}`,
        file: resolveFile(m[3]),
        line: Number(m[2])
      })
    } else if ((m = /^Warning--(.*)$/.exec(line))) {
      entries.push({ level: 'warning', message: `BibTeX: ${m[1]}` })
    } else if ((m = /^(WARN|ERROR) - (.*)$/.exec(line))) {
      const level = m[1] === 'ERROR' ? 'error' : 'warning'
      const body = m[2]
      let file: string | undefined
      let lineNum: number | undefined
      let search: LogSearch | undefined
      let text = body
      // Biber reports e.g. `BibTeX subsystem: /tmp/.../refs.bib_1234.utf8, line 42, warning: ...`
      const bibSub = /BibTeX subsystem:\s*([^,\n]+),\s*line\s*(\d+)/i.exec(body)
      if (bibSub) {
        const rawBib = bibSub[1].trim().replace(/_\d+\.utf8$/, '')
        const baseName = rawBib.split('/').pop() ?? rawBib
        lineNum = Number(bibSub[2])
        if (/\.bib$/i.test(baseName)) file = resolveFile(rawBib) ?? resolveFile(baseName)
        else {
          search = { kind: 'bib-line', line: lineNum, token: /found "([^"]+)"/.exec(body)?.[1], hash: /^[0-9a-f]{32}$/.exec(baseName)?.[0] }
        }
        text = body.replace(bibSub[0], '').replace(/^,\s*(?:(?:warning|error):\s*)?/, '') || body
      } else {
        const fileLine = /['"]([^'"]+\.bib)['"][^\n]*?\bline\s+(\d+)/i.exec(body)
        if (fileLine) {
          file = resolveFile(fileLine[1])
          lineNum = Number(fileLine[2])
        }
      }
      entries.push({ level, message: `Biber: ${text}`, file, line: lineNum, ...(search && { search }) })
    } else if ((m = XDVIPDFMX_LINE.exec(line))) {
      entries.push({ level: m[1].toLowerCase() === 'fatal' ? 'error' : 'warning', message: `xdvipdfmx: ${m[2]}` })
    }
  }
  return withHints(dedupe(entries))
}

/** Help text that TeX repeats for every LaTeX error; it says nothing about this one. */
const BOILERPLATE = /^(?:See the .+ for explanation\.|Type {2}H <return>|For immediate help type|Type X to quit|or enter new name\.|Enter file name:| ?(?:\.\.\.|->)|I suspect you have forgotten a|to read past where|I'll try to recover|you'd better type)/

function readErrorContext(lines: string[], start: number, message: string): { continuation: string[]; context?: string; line?: number; consumed: number } {
  // Long messages go on in lines that start with `(package)` or are indented below the first one.
  const continuation: string[] = []
  const named = /^(?:Package|Class|LaTeX\d?|Critical) .*(?:Error|error):/.test(message)
  let from = start
  while (named && from < Math.min(lines.length, start + 12)) {
    const m = /^(?:\([^()\s]+\)\s*| {10,})(\S.*)$/.exec(lines[from])
    if (!m) break
    continuation.push(m[1])
    from++
  }

  // TeX prints the help text and then a `l.<n> <source excerpt>` line, usually within a few lines.
  const collected: string[] = []
  const text = () => collected.filter((l) => l.trim() !== '' && !BOILERPLATE.test(l)).join('\n').trim() || undefined
  for (let k = from; k < Math.min(lines.length, from + 14); k++) {
    const l = lines[k]
    if (FILE_LINE_ERROR.test(l) || l.startsWith('! ')) break
    const ctx = CONTEXT_LINE.exec(l)
    collected.push(l)
    if (ctx) {
      let consumed = k + 1 - start
      // The excerpt continues on the next line (the part after the error point).
      if (k + 1 < lines.length && lines[k + 1].trim() !== '') {
        collected.push(lines[k + 1])
        consumed++
      }
      return { continuation, context: text(), line: Number(ctx[1]), consumed }
    }
    // An empty line ends the message, unless it separates it from the help text of a LaTeX error.
    if (l === '' && collected.length > 1 && !named) break
  }
  return { continuation, context: text(), consumed: from - start }
}

const KNOWN_OPEN_EXT = /\.(tex|sty|cls|cfg|def|clo|fd|aux|bbl|toc|ltx|ldf|out|lof|lot|nav|snm|bib|code\.tex|tikz)$/i

function scanParens(line: string, stack: StackEntry[], opts: ParseOptions, opened: Set<string>): void {
  const push = (name: string) => {
    const file = toProjectPath(name, opts)
    if (file) opened.add(file)
    stack.push(file ?? null)
  }
  for (let c = 0; c < line.length; c++) {
    const ch = line[c]
    if (ch === '(') {
      const rest = line.slice(c + 1)
      const q = QUOTED_FILE_OPEN.exec(rest)
      if (q && (q[1].includes('/') || KNOWN_OPEN_EXT.test(q[1]))) {
        push(q[1])
        c += q[0].length
        continue
      }
      const m = FILE_OPEN.exec(rest)
      const spaced = m && KNOWN_OPEN_EXT.test(m[0]) ? null : SPACED_FILE_OPEN.exec(rest)
      if (spaced && /\s/.test(spaced[0]) && !/\((?:\.{0,2}\/|\.)/.test(spaced[0])) {
        push(spaced[0])
        c += spaced[0].length
      } else if (m && (m[0].includes('/') || KNOWN_OPEN_EXT.test(m[0]))) {
        push(m[0])
        c += m[0].length
      } else {
        stack.push(undefined)
      }
    } else if (ch === ')') {
      if (stack.length > 0) stack.pop()
    }
  }
}

function looksLikeTexSource(p: string): boolean {
  return /\.(tex|sty|cls|bib|ltx|dtx|bbl|aux|def|cfg|tikz)$/i.test(p)
}

/** Converts a path seen in the log to a project-relative path, or undefined if it is outside. */
export function toProjectPath(p: string, opts: ParseOptions): string | undefined {
  let full: string
  if (p.startsWith('/')) {
    full = p
  } else {
    full = joinPosix(opts.root, opts.mainDir, p)
  }
  full = normalizePosix(full)
  const root = normalizePosix(opts.root)
  if (full === root || !full.startsWith(root + '/')) return undefined
  const rel = full.slice(root.length + 1)
  // Build products live in .underleaf/ and are not user files.
  if (rel.startsWith('.underleaf/')) return undefined
  return rel
}

function joinPosix(...parts: string[]): string {
  return parts.filter((s) => s !== '').join('/')
}

function normalizePosix(p: string): string {
  const out: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return '/' + out.join('/')
}

function cleanMessage(m: string): string {
  return m.replace(/\s+/g, ' ').trim()
}

function dedupe<T extends LogEntry>(entries: T[]): T[] {
  const seen = new Set<string>()
  return entries.filter((e) => {
    // Two different unknown commands on one line give the same message.
    const subject = /^Undefined control sequence/.test(e.message) ? undefinedCommand(e.context) : ''
    const key = `${e.level}|${e.file}|${e.line}|${e.message}|${subject}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
