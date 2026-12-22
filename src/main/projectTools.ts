import { promises as fs } from 'node:fs'
import path from 'node:path'
import { MACTEX_URL } from '../shared/buildStatus.ts'
import { extractPreambleInfo, findLabels, findStructureEvents, parseBibEntries } from '../shared/texScan.ts'
import type {
  FileNode,
  ProjectOutlineItem,
  ProjectPreambleContext,
  ProjectSymbols,
  SearchFileResult,
  SearchOptions,
  WordCount
} from '../shared/types.ts'
import { mapLimit, type Project } from './project.ts'
import { normalizeEol, readTextFile } from './textFile.ts'
import { findExecutable, runTool } from './tools.ts'

const TEXT_EXT = /\.(tex|bib|sty|cls|txt|md|bst|bbx|cbx|ltx|dtx|ins|cfg|def|tikz)$/i
const MAX_SEARCH_RESULTS = 2000

function allFiles(nodes: FileNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.type === 'dir') allFiles(n.children ?? [], out)
    else out.push(n.path)
  }
  return out
}

/**
 * Safely expands regex replacement strings (`$$`, `$&`, `$1`–`$99`) without corrupting
 * literal dollar amounts like `$10` when fewer capture groups exist.
 */
export function expandReplacement(replacement: string, fullMatch: string, groups: (string | undefined)[]): string {
  return replacement.replace(/\$(?:\$|&|(\d{1,2}))/g, (token, digits?: string) => {
    if (token === '$$') return '$'
    if (token === '$&') return fullMatch
    if (digits !== undefined) {
      const n = Number(digits)
      if (n >= 1 && n <= groups.length) return groups[n - 1] ?? ''
      // If a two-digit number exceeds group count (e.g. `$10` with 1 group), check single digit `$1` + `0`.
      if (digits.length === 2) {
        const d1 = Number(digits[0])
        if (d1 >= 1 && d1 <= groups.length) return (groups[d1 - 1] ?? '') + digits[1]
      }
      return token
    }
    return token
  })
}

export async function wordCount(project: Project): Promise<WordCount> {
  if (!findExecutable('texcount')) {
    throw new Error(`Counting words needs LaTeX, which is not installed on this Mac. You can get MacTeX for free from ${MACTEX_URL}.`)
  }
  const main = project.resolve(project.settings.mainFile)
  const { stdout, stderr, code } = await runTool('texcount', ['-inc', '-utf8', '-brief', main], { cwd: path.dirname(main) })
  if (code !== 0 && !stdout.trim()) {
    throw new Error(stderr || 'The words could not be counted. Make sure MacTeX is completely installed.')
  }
  return parseTexcountOutput(stdout, project, path.dirname(main))
}

export function parseTexcountOutput(stdout: string, project: Pick<Project, 'relative'>, mainDir: string): WordCount {
  const lineRe = /^(\d+)\+(\d+)\+(\d+)\s+\((\d+)\/(\d+)\/(\d+)\/(\d+)\)\s+(File\(s\) total|Sum count|File|Included file):\s*(.*)$/
  const files: WordCount['files'] = []
  let total: number[] | null = null
  let firstFileNums: number[] | null = null
  for (const raw of stdout.split(/\r?\n/)) {
    const m = lineRe.exec(raw.trim())
    if (!m) continue
    const nums = m.slice(1, 8).map(Number)
    if (m[8] === 'File(s) total' || m[8] === 'Sum count') {
      total = nums
    } else {
      if (!firstFileNums) firstFileNums = nums
      const filePart = m[9].trim()
      if (filePart) {
        const rel = project.relative(path.resolve(mainDir, filePart))
        files.push({ file: rel, words: nums[0] })
      }
    }
  }
  // A single file has no "total" line; its own line is the total.
  const finalTotal = total ?? firstFileNums ?? [0, 0, 0, 0, 0, 0, 0]
  return {
    words: finalTotal[0],
    headers: finalTotal[1],
    captions: finalTotal[2],
    mathInline: finalTotal[5],
    mathDisplay: finalTotal[6],
    files
  }
}

export function buildMatcher(opts: SearchOptions): RegExp {
  let source = opts.regex ? opts.query : opts.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (opts.wholeWord) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`
  return new RegExp(source, `gu${opts.caseSensitive ? '' : 'i'}`)
}

/** Replaces matches line by line, exactly as the search results list them. */
export function replaceInText(text: string, opts: SearchOptions, replacement: string): { text: string; count: number } {
  const re = buildMatcher(opts)
  let count = 0
  const lines = normalizeEol(text)
    .split('\n')
    .map((line) =>
      line.replace(re, (match: string, ...args: unknown[]) => {
        if (!match) return match
        count++
        if (!opts.regex) return replacement
        // Capture groups come before the numeric match offset.
        const groups = args.slice(0, args.findIndex((a) => typeof a === 'number')) as (string | undefined)[]
        return expandReplacement(replacement, match, groups)
      })
    )
  return { text: lines.join('\n'), count }
}

export async function searchProject(
  project: Project,
  opts: SearchOptions,
  overrides?: Record<string, string>
): Promise<SearchFileResult[]> {
  if (!opts.query) return []
  const textFiles = allFiles(await project.readTree()).filter((f) => TEXT_EXT.test(f))
  const contents = await mapLimit(textFiles, 16, async (file) => {
    if (overrides && Object.prototype.hasOwnProperty.call(overrides, file)) {
      return { file, text: overrides[file] }
    }
    const text = await readTextFile(project.resolve(file)).catch(() => null)
    return { file, text }
  })

  const re = buildMatcher(opts)
  const results: SearchFileResult[] = []
  let total = 0
  for (const { file, text } of contents) {
    if (text === null) continue
    const matches: SearchFileResult['matches'] = []
    const lines = normalizeEol(text).split('\n')
    for (let i = 0; i < lines.length && total < MAX_SEARCH_RESULTS; i++) {
      const lineText = lines[i]
      re.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = re.exec(lineText)) && total < MAX_SEARCH_RESULTS) {
        if (m[0].length === 0) {
          re.lastIndex++
          continue
        }
        const previewOffset = Math.max(0, m.index - 40)
        matches.push({
          line: i + 1,
          column: m.index,
          length: m[0].length,
          preview: lineText.slice(previewOffset, previewOffset + 160),
          previewOffset
        })
        total++
      }
    }
    if (matches.length) results.push({ file, matches })
    if (total >= MAX_SEARCH_RESULTS) break
  }
  return results
}

export async function replaceInProject(
  project: Project,
  opts: SearchOptions,
  replacement: string
): Promise<{ files: string[]; replacements: number }> {
  const textFiles = allFiles(await project.readTree()).filter((f) => TEXT_EXT.test(f))
  const changed: string[] = []
  let replacements = 0

  // A file reachable through a link as well must only be changed once.
  const seen = new Set<string>()
  await mapLimit(textFiles, 12, async (file) => {
    const real = await fs.realpath(project.resolve(file)).catch(() => null)
    if (!real || seen.has(real)) return
    seen.add(real)
    const text = await readTextFile(project.resolve(file)).catch(() => null)
    if (text === null) return
    const { text: next, count } = replaceInText(text, opts, replacement)
    if (count > 0) {
      await project.writeFileAtomic(file, next)
      changed.push(file)
      replacements += count
    }
  })

  changed.sort()
  return { files: changed, replacements }
}

/** Labels, bibliography keys and file names, for completion when texlab is not available. */
export async function projectSymbols(project: Project): Promise<ProjectSymbols> {
  const files = allFiles(await project.readTree())
  const symbols: ProjectSymbols = { labels: [], citations: [], files }
  const scanFiles = files.filter((f) => f.endsWith('.tex') || f.endsWith('.bib'))
  const scanned = await mapLimit(scanFiles, 16, async (file) => {
    const text = await readTextFile(project.resolve(file)).catch(() => '')
    if (file.endsWith('.tex')) {
      return { labels: findLabels(text).map((l) => ({ ...l, file })), citations: [] }
    }
    return { labels: [], citations: parseBibEntries(text) }
  })
  for (const s of scanned) {
    symbols.labels.push(...s.labels)
    symbols.citations.push(...s.citations)
  }
  return symbols
}

/** Resolves a TeX `\input`/`\include`/`\subfile` target relative to a base directory. */
async function resolveTexTarget(project: Project, baseDirAbs: string, target: string): Promise<string | null> {
  const cleaned = target.trim().replace(/^["']|["']$/g, '')
  if (!cleaned) return null
  const candidates = /\.[A-Za-z0-9]+$/.test(cleaned) ? [cleaned] : [`${cleaned}.tex`, cleaned, `${cleaned}.sty`]
  for (const cand of candidates) {
    const abs = path.resolve(baseDirAbs, cand)
    const rel = project.relative(abs)
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue
    try {
      const verified = project.resolve(rel)
      const stat = await fs.stat(verified)
      if (stat.isFile()) return rel
    } catch {
      // Try next candidate
    }
  }
  return null
}

/**
 * Scans the entire thesis outline by following `\input`, `\include`, and `\subfile`
 * from `project.settings.mainFile` with cycle protection.
 */
export async function projectOutline(project: Project): Promise<ProjectOutlineItem[]> {
  const mainFile = project.settings.mainFile
  const mainDirAbs = path.dirname(project.resolve(mainFile))
  const items: ProjectOutlineItem[] = []
  const activeStack = new Set<string>()
  const visitedCount = new Map<string, number>()

  const walk = async (rel: string, currentDirAbs: string, depth: number): Promise<void> => {
    if (depth > 16 || activeStack.has(rel) || (visitedCount.get(rel) ?? 0) > 4) return
    let text: string
    try {
      text = await readTextFile(project.resolve(rel))
    } catch {
      return
    }
    activeStack.add(rel)
    visitedCount.set(rel, (visitedCount.get(rel) ?? 0) + 1)
    for (const ev of findStructureEvents(text)) {
      if (ev.kind === 'section') {
        items.push({ level: ev.level, title: ev.title, line: ev.line, file: rel })
      } else {
        // TeX resolves \input/\include relative to mainDir, while \subfile resolves relative to the calling file's dir.
        const searchDir = ev.cmd === 'subfile' ? currentDirAbs : mainDirAbs
        const resolved =
          (await resolveTexTarget(project, searchDir, ev.target)) ??
          (searchDir !== currentDirAbs ? await resolveTexTarget(project, currentDirAbs, ev.target) : null)
        if (resolved) {
          await walk(resolved, path.dirname(project.resolve(resolved)), depth + 1)
        }
      }
    }
    activeStack.delete(rel)
  }

  await walk(mainFile, mainDirAbs, 0)
  return items
}

/**
 * Collects project-wide preamble context (`\newcommand`, `\DeclareMathOperator`,
 * `\graphicspath`, `babel`/`polyglossia` language, `fontspec`) from `mainFile`
 * and any `\input`ted preamble files.
 */
export async function projectPreambleContext(project: Project): Promise<ProjectPreambleContext> {
  const mainFile = project.settings.mainFile
  const mainDirAbs = path.dirname(project.resolve(mainFile))
  const macros: Record<string, string> = {}
  const graphicsPaths: string[] = []
  const seenGraphics = new Set<string>()
  let language: string | null = null
  let needsUnicodeEngine = false
  const visited = new Set<string>()
  const files: string[] = []

  const walk = async (rel: string, depth: number): Promise<void> => {
    if (depth > 10 || visited.has(rel)) return
    let text: string
    try {
      text = await readTextFile(project.resolve(rel))
    } catch {
      return
    }
    visited.add(rel)
    files.push(rel)
    const slice = extractPreambleInfo(text)
    Object.assign(macros, slice.macros)
    for (const gp of slice.graphicsPaths) {
      if (!seenGraphics.has(gp)) {
        seenGraphics.add(gp)
        graphicsPaths.push(gp)
      }
    }
    if (slice.language) language = slice.language
    if (slice.needsUnicodeEngine) needsUnicodeEngine = true

    for (const inp of slice.inputs) {
      const resolved =
        (await resolveTexTarget(project, mainDirAbs, inp)) ??
        (await resolveTexTarget(project, path.dirname(project.resolve(rel)), inp))
      if (resolved) await walk(resolved, depth + 1)
    }
  }

  await walk(mainFile, 0)
  return { macros, graphicsPaths, language, needsUnicodeEngine, files }
}
