import type { LogSearch, ParsedLogEntry } from './logParser.ts'
import type { LogEntry } from './types.ts'

export interface LogProject {
  /** Project-relative paths of all files; only .tex-like and .bib files are read. */
  files: readonly string[]
  readFile(path: string): Promise<string>
  /** MD5 as lower-case hex. Biber names its temporary copy after the hash of the .bib file's name. */
  md5?(text: string): string
}

const SOURCE = /\.(?:tex|ltx|sty|cls|tikz)$/i
const BIB = /\.bib$/i

interface Place {
  file: string
  line?: number
}

/**
 * Finds the place of entries whose log message does not name it (an unclosed brace, a missing
 * character, a .bib file) and returns plain log entries. Files are read only when needed.
 */
export async function locateLogEntries(entries: readonly ParsedLogEntry[], project: LogProject): Promise<LogEntry[]> {
  const cache = new Map<string, Promise<string>>()
  const read = (file: string): Promise<string> => {
    let text = cache.get(file)
    if (!text) cache.set(file, (text = project.readFile(file).catch(() => '')))
    return text
  }
  const out: LogEntry[] = []
  for (const { search, ...entry } of entries) {
    const place = search && (await find(search, project, read))
    if (place) {
      entry.file = place.file
      entry.line = place.line
      if (search.kind === 'unclosed') entry.hint = `The ${search.text[0]} on this line is never closed. Add the missing ${search.text[0] === '{' ? '}' : ']'} after the text it belongs to.`
    }
    out.push(entry)
  }
  return out
}

async function find(search: LogSearch, { files, md5 }: LogProject, read: (file: string) => Promise<string>): Promise<Place | undefined> {
  if (search.kind === 'bib-line') return findBibLine(search, files.filter((f) => BIB.test(f)), read, md5)

  const sources = files.filter((f) => SOURCE.test(f))
  const match = (text: string): number =>
    search.kind === 'unclosed'
      ? findUnclosed(text, search.text, search.command)
      : search.kind === 'unclosed-environment'
        ? findOpenEnvironment(text, search.name)
        : search.kind === 'character'
          ? firstIndex(text, search.characters)
          : search.kind === 'package'
            ? findLoading(text, search.name)
            : findBibliography(text, search.name)
  // Files that LaTeX opened come first, so an old copy of a chapter is never blamed.
  const opened = 'files' in search ? search.files.filter((f) => SOURCE.test(f)) : []
  for (const file of new Set([...opened, ...sources])) {
    const text = await read(file)
    const at = match(text)
    if (at >= 0) return { file, line: lineAt(text, at) }
  }
  return undefined
}

async function findBibLine(
  search: Extract<LogSearch, { kind: 'bib-line' }>,
  bibs: string[],
  read: (file: string) => Promise<string>,
  md5: LogProject['md5']
): Promise<Place | undefined> {
  // The hashed name is the one written in the document, which may be relative to a subfolder.
  const spellings = (file: string) => file.split('/').map((_, i, parts) => parts.slice(i).join('/'))
  const named = search.hash && md5 ? bibs.find((f) => spellings(f).some((name) => md5(name) === search.hash)) : undefined
  if (named) return { file: named, line: search.line }

  const hits: string[] = []
  for (const file of bibs) {
    const line = (await read(file)).split('\n')[search.line - 1]
    if (line !== undefined && (!search.token || line.includes(search.token))) hits.push(file)
  }
  const file = hits.length === 1 ? hits[0] : bibs.length === 1 ? bibs[0] : undefined
  return file ? { file, line: search.line } : undefined
}

const lineAt = (text: string, index: number): number => text.slice(0, index).split('\n').length

/** The source without comments and white space, and the original index of every kept character. */
function squash(text: string): { text: string; index: number[] } {
  let out = ''
  const index: number[] = []
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '%') {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++
      continue
    }
    if (/\s/.test(c)) continue
    out += c
    index.push(i)
    if (c === '\\' && i + 1 < text.length && !/\s/.test(text[i + 1])) {
      out += text[++i]
      index.push(i)
    }
  }
  return { text: out, index }
}

/** Index of the bracket that starts with the text TeX was reading and has no counterpart. */
export function findUnclosed(source: string, runaway: string, command?: string): number {
  // TeX prints empty lines as \par; the words before the first one are enough to find the place.
  const needle = squash(runaway.split(/\\par\b/)[0]).text.slice(0, 80)
  if (needle.length < 2) return -1
  const s = squash(source)
  const candidates: number[] = []
  for (let at = s.text.indexOf(needle); at >= 0; at = s.text.indexOf(needle, at + 1)) {
    if (!isClosed(s.text, at)) candidates.push(at)
  }
  const preferred = command ? candidates.find((at) => s.text.slice(0, at).endsWith(command)) : undefined
  const at = preferred ?? candidates[0]
  return at === undefined ? -1 : s.index[at]
}

function isClosed(text: string, start: number): boolean {
  const square = text[start] === '['
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth <= 0) return !square
    } else if (square && c === ']' && depth === 0) return true
  }
  return false
}

function findOpenEnvironment(text: string, name: string): number {
  const at = text.lastIndexOf(`\\begin{${name}}`)
  return at >= 0 && text.indexOf(`\\end{${name}}`, at) < 0 ? at : -1
}

function firstIndex(text: string, needles: string[]): number {
  const found = needles.map((n) => text.indexOf(n)).filter((i) => i >= 0)
  return found.length ? Math.min(...found) : -1
}

function findLoading(text: string, name: string): number {
  for (const m of text.matchAll(/\\(?:usepackage|RequirePackage|documentclass|LoadClass)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g)) {
    const names = m[1].split(',').map((n) => n.trim())
    // With several names over several lines, point at the one that is missing.
    if (names.includes(name) && !isCommented(text, m.index)) return m.index + m[0].lastIndexOf('{') + m[1].indexOf(name) + 1
  }
  return -1
}

const isCommented = (text: string, index: number): boolean => /(?:^|[^\\])%[^\n]*$/.test(text.slice(0, index))

function findBibliography(text: string, name: string): number {
  const stem = name.replace(BIB, '')
  for (const m of text.matchAll(/\\(?:addbibresource|bibliography)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g)) {
    const named = m[1].split(',').map((n) => (n.trim().split('/').pop() ?? '').replace(BIB, ''))
    if (named.includes(stem) && !isCommented(text, m.index)) return m.index
  }
  return -1
}
