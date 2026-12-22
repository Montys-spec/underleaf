import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import path from 'node:path'
import { locateLogEntries } from '../shared/logLocate.ts'
import { latexmkEntries, parseLatexLog, type ParsedLogEntry } from '../shared/logParser.ts'
import { compileHints, extractPreambleInfo } from '../shared/texScan.ts'
import type { BuildScript, CompileResult, CompileStageEvent, FileNode, LogEntry, ProjectSettings, ResolvedCompiler } from '../shared/types.ts'
import { atomicCopyFile, mapLimit, META_DIR, saveProblem, type Project } from './project.ts'
import { readTextFile } from './textFile.ts'
import { TOOL_ENV } from './tools.ts'
import { projectBuildScript, withoutProjectScript } from './trust.ts'

const ENGINE_FLAG: Record<ResolvedCompiler, string> = {
  pdflatex: '-pdf',
  xelatex: '-pdfxe',
  lualatex: '-pdflua'
}

const TIMEOUT_MS = 4 * 60 * 1000
const KILL_GRACE_MS = 2000
const MAX_OUTPUT_CHARS = 4 * 1024 * 1024

export function parseCompileStage(chunk: string): CompileStageEvent | null {
  for (const raw of chunk.split(/\r?\n/)) {
    const line = raw.trim()
    const run = /^Run number (\d+) of rule '([^']+)'/.exec(line)
    if (run) {
      const pass = Number(run[1])
      const rule = run[2].toLowerCase()
      if (rule.includes('pdflatex')) return { stage: `pdfLaTeX · pass ${pass}` }
      if (rule.includes('xelatex')) return { stage: `XeLaTeX · pass ${pass}` }
      if (rule.includes('lualatex')) return { stage: `LuaLaTeX · pass ${pass}` }
      if (rule.includes('biber')) return { stage: 'Biber' }
      if (rule.includes('bibtex')) return { stage: 'BibTeX' }
      if (rule.includes('glossar')) return { stage: 'Glossaries' }
      if (rule.includes('makeindex') || rule.includes('index')) return { stage: 'MakeIndex' }
      return { stage: `${run[2].split(/\s+/)[0]} · pass ${pass}` }
    }
    if (/^Running 'biber\b/i.test(line)) return { stage: 'Biber' }
    if (/^Running 'bibtex\b/i.test(line)) return { stage: 'BibTeX' }
    if (/^Running 'makeglossaries\b/i.test(line)) return { stage: 'Glossaries' }
    if (/^Running 'makeindex\b/i.test(line)) return { stage: 'MakeIndex' }
  }
  return null
}

/**
 * Where the finished PDF of a document is kept. TeX writes its own output in place and deletes it
 * after a fatal error, so viewing, saving and SyncTeX use this copy of the last complete build.
 */
export function previewPdfPath(outDir: string, mainFile: string): string {
  return path.join(outDir, '.preview', `${path.basename(mainFile, path.extname(mainFile))}.pdf`)
}

async function updatePreview(pdfPath: string, preview: string): Promise<void> {
  await fs.mkdir(path.dirname(preview), { recursive: true })
  await atomicCopyFile(pdfPath, preview)
  const synctex = (pdf: string) => pdf.replace(/\.pdf$/, '.synctex.gz')
  await atomicCopyFile(synctex(pdfPath), synctex(preview)).catch(() => {})
}

/** Project files listed in TeX's record of everything it read (`.fls`). */
export function parseRecorder(fls: string, root: string): string[] {
  const cwd = /^PWD (.*)$/m.exec(fls)?.[1] ?? root
  const files = new Set<string>()
  for (const m of fls.matchAll(/^INPUT (.*)$/gm)) {
    const rel = path.relative(root, path.resolve(cwd, m[1])).split(path.sep).join('/')
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.startsWith(`${META_DIR}/`)) files.add(rel)
  }
  return [...files]
}

/** Fills in the file and line of entries that the log only describes. */
async function locate(project: Project, entries: ParsedLogEntry[]): Promise<LogEntry[]> {
  const files: string[] = []
  // Listing a large project takes a moment and is rarely needed.
  if (entries.some((e) => e.search)) {
    const add = (nodes: FileNode[]) => {
      for (const n of nodes) {
        if (n.type === 'file') files.push(n.path)
        else add(n.children ?? [])
      }
    }
    add(await project.readTree().catch(() => []))
  }
  return locateLogEntries(entries, {
    files,
    readFile: (file) => readTextFile(project.resolve(file)),
    md5: (text) => createHash('md5').update(text).digest('hex')
  })
}

/** Says why a build failed when TeX itself reported no error. */
function unexplainedFailure(timedOut: boolean, rawLog: string): string {
  if (timedOut) return `Stopped after ${TIMEOUT_MS / 60_000} minutes. The document probably contains an endless loop.`
  if (/^No pages of output/m.test(rawLog)) return 'The document is empty: there is nothing to print between \\begin{document} and \\end{document} yet.'
  return 'LaTeX stopped without saying why. The raw logs below may show the reason; “Recompile from scratch” often helps.'
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (pid) {
    try {
      process.kill(-pid, signal)
      return
    } catch {
      // Fall back to direct child kill if process group already exited or isn't leader.
    }
  }
  try {
    child.kill(signal)
  } catch {
    // Process already gone.
  }
}

/** latexmk passes names through a shell and TeX, where these characters have a meaning of their own. */
const UNSAFE_PATH = /[`$"\\\n\r]/

export function latexmkArgs(settings: ProjectSettings, compiler: ResolvedCompiler, outDir: string, fileName: string): string[] {
  const args = [ENGINE_FLAG[compiler] ?? '-pdf', '-f', '-interaction=nonstopmode', '-file-line-error', '-synctex=1']
  if (settings.shellEscape) args.push('-shell-escape')
  // Fast single-pass preview: skip bibtex/biber and repeated cross-ref runs.
  if (settings.draftMode) args.push('-bibtex-', '-e', '$max_repeat=1')
  // A name starting with "-" would be read as an option.
  args.push(`-outdir=${outDir}`, fileName.startsWith('-') ? `./${fileName}` : fileName)
  return args
}

export class CompileRunner {
  private child?: ChildProcess
  private exitPromise?: Promise<void>
  /** Bumped by every new compile and every stop; a run whose number is out of date has been cancelled. */
  private generation = 0

  async compile(
    project: Project,
    activeFile?: string,
    savePdf = false,
    onStage?: (stage: CompileStageEvent) => void,
    /** Whether the project's own latexmkrc may run. */
    trusts: (script: BuildScript) => Promise<boolean> = async () => false
  ): Promise<CompileResult> {
    // Claimed before anything is awaited, so a stop right after this call is not missed.
    const run = ++this.generation
    await this.endChild()
    const isCancelled = () => run !== this.generation
    const started = Date.now()
    const { mainFile, compiler } = await resolveTarget(project, activeFile)
    const mainAbs = project.resolve(mainFile)
    const jobname = path.basename(mainFile, path.extname(mainFile))
    const outDir = project.buildDirFor(mainFile)
    const pdfPath = path.join(outDir, `${jobname}.pdf`)
    const logPath = path.join(outDir, `${jobname}.log`)

    try {
      await fs.access(mainAbs)
    } catch {
      return failure(started, mainFile, compiler, `Main file "${mainFile}" does not exist. Choose another one in Project settings.`)
    }

    if (UNSAFE_PATH.test(mainAbs)) {
      return failure(started, mainFile, compiler, `"${mainAbs}" cannot be compiled because the name contains one of the characters \` $ " \\. Rename the file or folder and try again.`)
    }

    try {
      await fs.mkdir(outDir, { recursive: true })
      await fs.access(outDir, constants.W_OK)
    } catch (err) {
      return failure(started, mainFile, compiler, `The PDF cannot be made because nothing can be written to the project folder: ${saveProblem(err)}`)
    }
    // \include{dir/file} writes dir/file.aux into the output directory, which must already exist.
    await mirrorDirectories(project, path.dirname(mainAbs), outDir)

    const script = await projectBuildScript(path.dirname(mainAbs))
    const blockedScript = script && !(await trusts(script)) ? script : undefined
    const args = latexmkArgs(project.settings, compiler, outDir, path.basename(mainAbs))
    if (blockedScript) args.unshift(...(await withoutProjectScript()))
    // After a draft, latexmk believes everything is up to date although references are still missing.
    const draftMarker = path.join(outDir, '.draft')
    const draft = Boolean(project.settings.draftMode)
    const afterDraft = !draft && (await fs.access(draftMarker).then(() => true, () => false))
    if (afterDraft) args.unshift('-g')
    if (draft) await fs.writeFile(draftMarker, '')

    const env = {
      ...TOOL_ENV,
      // Stop TeX from wrapping log lines at 79 columns, which makes the log parseable.
      max_print_line: '10000',
      error_line: '254',
      half_error_line: '238',
      // Don't let TeX try to generate missing fonts. Checks such as \IfFontExistsTF{Calibri}
      // otherwise run mktextfm, which takes many seconds per font and can drop junk
      // folders into the project.
      MKTEXTFM: '0',
      MKTEXMF: '0'
    }

    onStage?.({ stage: `${{ pdflatex: 'pdfLaTeX', xelatex: 'XeLaTeX', lualatex: 'LuaLaTeX' }[compiler]} · starting` })

    let output = ''
    let truncated = false
    const appendOutput = (chunk: string) => {
      output += chunk
      if (output.length > MAX_OUTPUT_CHARS) {
        output = output.slice(output.length - MAX_OUTPUT_CHARS)
        truncated = true
      }
      if (onStage) {
        const stage = parseCompileStage(chunk)
        if (stage) onStage(stage)
      }
    }

    // Stopped, or replaced by a newer compile, while the document was still being looked up.
    if (isCancelled()) return { ...failure(started, mainFile, compiler, 'Cancelled'), status: 'cancelled', entries: [] }

    let exitCode: number | null = null
    let timedOut = false
    let missingTex = false
    let resolveExit!: () => void
    this.exitPromise = new Promise<void>((r) => {
      resolveExit = r
    })

    exitCode = await new Promise<number | null>((resolve) => {
      const child = spawn('latexmk', args, { cwd: path.dirname(mainAbs), env, detached: true })
      this.child = child
      let killTimer: NodeJS.Timeout | undefined
      const timer = setTimeout(() => {
        timedOut = true
        killProcessGroup(child, 'SIGTERM')
        killTimer = setTimeout(() => killProcessGroup(child, 'SIGKILL'), KILL_GRACE_MS)
      }, TIMEOUT_MS)
      child.stdout.on('data', (d) => appendOutput(String(d)))
      child.stderr.on('data', (d) => appendOutput(String(d)))
      child.on('error', (err) => {
        appendOutput(`\n${err.message}`)
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          missingTex = true
          appendOutput('\nlatexmk was not found. Install MacTeX from https://tug.org/mactex/.')
        }
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (killTimer) clearTimeout(killTimer)
        if (this.child === child) this.child = undefined
        resolveExit()
        resolve(code)
      })
    })
    this.exitPromise = undefined

    if (truncated) output = '[output truncated to last 4 MB]\n' + output

    // Without LaTeX, any log on disk is from an earlier build.
    const rawLog = missingTex ? '' : await fs.readFile(logPath, 'utf8').catch(() => '')
    const parseOpts = { root: project.root, mainDir: project.relative(path.dirname(mainAbs)) }
    const entries = await locate(project, [
      ...parseLatexLog(rawLog, parseOpts),
      // A draft stops after one pass on purpose, which latexmk reports as a failure.
      ...(draft ? [] : latexmkEntries(output, parseOpts))
    ])
    const cancelled = isCancelled()
    const preview = previewPdfPath(outDir, mainFile)
    const exists = (file: string) => fs.access(file).then(() => true, () => false)
    // After a fatal error the file on disk, if any, belongs to an earlier build.
    const hasPdf = !missingTex && !/^(?:(?:!|.*:\d+:) +==> Fatal error occurred|No pages of output)/m.test(rawLog) && (await exists(pdfPath))
    if (hasPdf && !cancelled) await updatePreview(pdfPath, preview)

    if (missingTex) {
      entries.push({ level: 'error', message: 'LaTeX is not installed. Underleaf needs MacTeX, which is free, to make PDFs.' })
    }
    const hasErrors = entries.some((e) => e.level === 'error')
    const status = cancelled ? 'cancelled' : (draft ? hasPdf : exitCode === 0) && !hasErrors ? 'success' : 'failure'
    if (status === 'failure' && !hasErrors) entries.push({ level: 'error', message: unexplainedFailure(timedOut, rawLog) })
    if (afterDraft && status !== 'cancelled') await fs.rm(draftMarker, { force: true })
    const fls = await fs.readFile(path.join(outDir, `${jobname}.fls`), 'utf8').catch(() => '')
    // Keep a copy beside the source, like a normal LaTeX setup. Only clean builds overwrite it,
    // so a broken compile never replaces the last good PDF.
    let savedPdf: string | undefined
    if (savePdf && hasPdf && status === 'success') {
      const target = path.join(path.dirname(mainAbs), `${jobname}.pdf`)
      const targetRel = project.relative(target)
      try {
        project.markOwnWrite(targetRel)
        await atomicCopyFile(preview, target)
        project.markOwnWrite(targetRel)
        savedPdf = targetRel
      } catch (err) {
        entries.push({ level: 'warning', message: `Could not save the PDF next to ${mainFile}: ${(err as Error).message}` })
      }
    }
    return {
      status,
      hasPdf,
      pdfPath: hasPdf ? preview : undefined,
      pdfOutdated: !hasPdf && (await exists(preview)),
      missingTex,
      inputs: parseRecorder(fls, project.root),
      entries,
      rawLog,
      output,
      durationMs: Date.now() - started,
      mainFile,
      compiler,
      savedPdf,
      blockedScript
    }
  }

  stop(): void {
    this.generation++
    this.killChild()
  }

  async stopAndWait(): Promise<void> {
    this.generation++
    await this.endChild()
  }

  private killChild(): void {
    const child = this.child
    if (!child) return
    killProcessGroup(child, 'SIGTERM')
    const force = setTimeout(() => {
      if (this.child === child) killProcessGroup(child, 'SIGKILL')
    }, KILL_GRACE_MS)
    child.once('close', () => clearTimeout(force))
  }

  private async endChild(): Promise<void> {
    const wait = this.exitPromise
    this.killChild()
    if (wait) await wait
  }
}

async function mirrorDirectories(project: Project, srcDir: string, outDir: string): Promise<void> {
  if (!srcDir.startsWith(project.root)) return
  const dirsToCreate: string[] = []
  const visited = new Set<string>([srcDir])

  const walk = async (dir: string): Promise<void> => {
    const dirents = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    const subdirs = dirents.filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules')
    await mapLimit(subdirs, 12, async (d) => {
      const full = path.join(dir, d.name)
      const real = await fs.realpath(full).catch(() => full)
      if (visited.has(real)) return
      visited.add(real)
      dirsToCreate.push(path.join(outDir, path.relative(srcDir, full)))
      await walk(full)
    })
  }
  await walk(srcDir)
  await mapLimit(dirsToCreate, 16, (d) => fs.mkdir(d, { recursive: true }).then(() => undefined))
}

/** Checks if `mainFile` or any `\input`-ed preamble file requires XeLaTeX/LuaLaTeX. */
async function preambleNeedsUnicode(project: Project, mainFile: string): Promise<boolean> {
  const visited = new Set<string>()
  const queue: string[] = [mainFile]
  const baseDir = path.dirname(project.resolve(mainFile))

  while (queue.length > 0 && visited.size < 25) {
    const rel = queue.shift()!
    if (visited.has(rel)) continue
    visited.add(rel)
    let text: string
    try {
      text = await readTextFile(project.resolve(rel))
    } catch {
      continue
    }
    const info = extractPreambleInfo(text)
    if (info.needsUnicodeEngine) return true
    for (const inp of info.inputs) {
      for (const cand of [inp, `${inp}.tex`, `${inp}.sty`]) {
        const abs = path.resolve(baseDir, cand)
        const relCand = project.relative(abs)
        if (!relCand.startsWith('..') && !visited.has(relCand)) {
          try {
            await fs.access(project.resolve(relCand))
            queue.push(relCand)
            break
          } catch {
            // Try next candidate extension.
          }
        }
      }
    }
  }
  return false
}

/**
 * Which document to build, and with which engine.
 * - When `compileTargetMode === 'main'`, always builds `project.settings.mainFile`.
 * - In `'auto'` mode (default), builds `activeFile` when it is standalone, or follows
 *   `% !TEX root` / `\documentclass[root]{subfiles}` to its root document.
 * - `% !TEX program`, or packages such as fontspec (in mainFile or its inputted preamble)
 *   override the project's engine when pdflatex is selected.
 */
export async function resolveTarget(project: Project, activeFile?: string): Promise<{ mainFile: string; compiler: ResolvedCompiler }> {
  const read = (rel: string) => readTextFile(project.resolve(rel)).then(compileHints, () => null)
  let mainFile = project.settings.mainFile
  const mode = project.settings.compileTargetMode ?? 'auto'
  if (mode === 'auto' && activeFile?.endsWith('.tex')) {
    const hints = await read(activeFile)
    if (hints?.root) {
      const root = project.relative(path.resolve(path.dirname(project.resolve(activeFile)), hints.root))
      if (!root.startsWith('..')) mainFile = root
    } else if (hints?.standalone) {
      mainFile = activeFile
    }
  }
  const hints = await read(mainFile)
  const configured = project.settings.compiler ?? 'auto'
  const autoOrPdf = configured === 'auto' || configured === 'pdflatex'
  let needsUnicode = Boolean(hints?.needsUnicodeEngine)
  if (!needsUnicode && !hints?.engine && autoOrPdf) {
    needsUnicode = await preambleNeedsUnicode(project, mainFile)
  }
  const compiler: ResolvedCompiler =
    hints?.engine ?? (autoOrPdf ? (needsUnicode ? 'xelatex' : 'pdflatex') : configured)
  return { mainFile, compiler }
}

function failure(started: number, mainFile: string, compiler: ResolvedCompiler, message: string): CompileResult {
  return {
    status: 'failure',
    hasPdf: false,
    entries: [{ level: 'error', message }],
    rawLog: '',
    output: message,
    durationMs: Date.now() - started,
    mainFile,
    compiler
  }
}
