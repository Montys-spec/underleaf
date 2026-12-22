import { spawn, type ChildProcess } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { latexmkEntries, parseLatexLog } from '../shared/logParser.ts'
import { compileHints, extractPreambleInfo } from '../shared/texScan.ts'
import type { BuildScript, CompileResult, CompileStageEvent, ProjectSettings, ResolvedCompiler } from '../shared/types.ts'
import { atomicCopyFile, mapLimit, type Project } from './project.ts'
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
    await this.stopAndWait()
    const run = ++this.generation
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

    await fs.mkdir(outDir, { recursive: true })
    // \include{dir/file} writes dir/file.aux into the output directory, which must already exist.
    await mirrorDirectories(project, path.dirname(mainAbs), outDir)

    const script = await projectBuildScript(path.dirname(mainAbs))
    const blockedScript = script && !(await trusts(script)) ? script : undefined
    const args = latexmkArgs(project.settings, compiler, outDir, path.basename(mainAbs))
    if (blockedScript) args.unshift(...(await withoutProjectScript()))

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
    let resolveExit!: () => void
    this.exitPromise = new Promise<void>((r) => {
      resolveExit = r
    })

    exitCode = await new Promise<number | null>((resolve) => {
      const child = spawn('latexmk', args, { cwd: path.dirname(mainAbs), env, detached: true })
      this.child = child
      let killTimer: NodeJS.Timeout | undefined
      const timer = setTimeout(() => {
        killProcessGroup(child, 'SIGTERM')
        killTimer = setTimeout(() => killProcessGroup(child, 'SIGKILL'), KILL_GRACE_MS)
      }, TIMEOUT_MS)
      child.stdout.on('data', (d) => appendOutput(String(d)))
      child.stderr.on('data', (d) => appendOutput(String(d)))
      child.on('error', (err) => {
        appendOutput(`\n${err.message}`)
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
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

    const rawLog = await fs.readFile(logPath, 'utf8').catch(() => '')
    const parseOpts = { root: project.root, mainDir: project.relative(path.dirname(mainAbs)) }
    const entries = parseLatexLog(rawLog, parseOpts)
    entries.push(...latexmkEntries(output, parseOpts))
    const hasPdf = await fs
      .access(pdfPath)
      .then(() => true)
      .catch(() => false)

    const hasErrors = entries.some((e) => e.level === 'error')
    const status = isCancelled() ? 'cancelled' : exitCode === 0 && !hasErrors ? 'success' : 'failure'
    // Keep a copy beside the source, like a normal LaTeX setup. Only clean builds overwrite it,
    // so a broken compile never replaces the last good PDF.
    let savedPdf: string | undefined
    if (savePdf && hasPdf && status === 'success') {
      const target = path.join(path.dirname(mainAbs), `${jobname}.pdf`)
      const targetRel = project.relative(target)
      try {
        project.markOwnWrite(targetRel)
        await atomicCopyFile(pdfPath, target)
        project.markOwnWrite(targetRel)
        savedPdf = targetRel
      } catch (err) {
        entries.push({ level: 'warning', message: `Could not save the PDF next to ${mainFile}: ${(err as Error).message}` })
      }
    }
    return {
      status,
      hasPdf,
      pdfPath: hasPdf ? pdfPath : undefined,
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
    const child = this.child
    if (!child) return
    killProcessGroup(child, 'SIGTERM')
    const force = setTimeout(() => {
      if (this.child === child) killProcessGroup(child, 'SIGKILL')
    }, KILL_GRACE_MS)
    child.once('close', () => clearTimeout(force))
  }

  async stopAndWait(): Promise<void> {
    const wait = this.exitPromise
    this.stop()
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
