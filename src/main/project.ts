import { createHash } from 'node:crypto'
import { constants, promises as fs, realpathSync, watch, type FSWatcher } from 'node:fs'
import path from 'node:path'
import { encodeLike } from './textFile.ts'
import type { FileNode, FsChangeEvent, ProjectInfo, ProjectSettings } from '../shared/types.ts'

export const META_DIR = '.underleaf'
const SETTINGS_FILE = 'settings.json'
export const TMP_PREFIX = '.underleaf-tmp-'

/** Entries that never show up in the file tree. */
const HIDDEN = new Set([META_DIR, '.git', 'node_modules', '.DS_Store', '.Trash'])
/** LaTeX by-products that may exist from compiles outside Underleaf. */
const AUX_EXT = /\.(aux|log|fls|fdb_latexmk|synctex\.gz|synctex|out|toc|lof|lot|bbl|blg|bcf|run\.xml|nav|snm|vrb|xdv|dvi|idx|ilg|ind|glo|gls|glg)$/

const DEFAULT_SETTINGS: ProjectSettings = {
  mainFile: 'main.tex',
  compiler: 'auto',
  compileTargetMode: 'auto',
  shellEscape: false,
  draftMode: false
}

/** Settings travel with the project, so keep only values of the expected kind. */
export function sanitizeSettings(raw: unknown): ProjectSettings {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const compilers: ProjectSettings['compiler'][] = ['auto', 'pdflatex', 'xelatex', 'lualatex']
  return {
    mainFile: typeof s.mainFile === 'string' && s.mainFile ? s.mainFile : DEFAULT_SETTINGS.mainFile,
    compiler: compilers.find((c) => c === s.compiler) ?? DEFAULT_SETTINGS.compiler,
    compileTargetMode: s.compileTargetMode === 'main' ? 'main' : 'auto',
    shellEscape: s.shellEscape === true,
    draftMode: s.draftMode === true
  }
}

const OWN_WRITE_TTL_MS = 1500
const OWN_WRITE_PRUNE_MS = 10_000

/** Runs an async mapper with bounded concurrency. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      results[idx] = await fn(items[idx], idx)
    }
  })
  await Promise.all(workers)
  return results
}

function makeTmpPath(targetPath: string): string {
  const dir = path.dirname(targetPath)
  const rand = Math.random().toString(36).slice(2, 8)
  return path.join(dir, `${TMP_PREFIX}${process.pid}-${Date.now()}-${rand}`)
}

/** The real file behind a path, so replacing it keeps symbolic links intact. */
async function writeTarget(filePath: string): Promise<{ target: string; mode?: number }> {
  const target = await fs.realpath(filePath).catch(() => null)
  if (!target) return { target: filePath }
  // Renaming over a write-protected file would succeed, so respect the protection explicitly.
  await fs.access(target, constants.W_OK)
  return { target, mode: (await fs.stat(target)).mode & 0o7777 }
}

/** Writes a file atomically via a sibling temp file and rename, cleaning up on error. */
export async function atomicWriteFile(filePath: string, data: string | Uint8Array): Promise<void> {
  const { target, mode } = await writeTarget(filePath)
  const tmp = makeTmpPath(target)
  try {
    await fs.writeFile(tmp, data, typeof data === 'string' ? 'utf8' : undefined)
    if (mode !== undefined) await fs.chmod(tmp, mode)
    await fs.rename(tmp, target)
  } catch (err) {
    await fs.unlink(tmp).catch(() => {})
    throw err
  }
}

/** Copies a file atomically via a sibling temp file and rename, cleaning up on error. */
export async function atomicCopyFile(srcPath: string, destPath: string): Promise<void> {
  const { target } = await writeTarget(destPath)
  const tmp = makeTmpPath(target)
  try {
    await fs.copyFile(srcPath, tmp)
    await fs.rename(tmp, target)
  } catch (err) {
    await fs.unlink(tmp).catch(() => {})
    throw err
  }
}

/** Deterministic, collision-free subdirectory name under `.underleaf/build/` for a given `.tex` path. */
export function buildNamespace(relPath: string): string {
  const normalized = relPath.split(path.sep).join('/').replace(/^\.\//, '')
  const stem = path.posix
    .basename(normalized, path.posix.extname(normalized))
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .slice(0, 32) || 'doc'
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 8)
  return `${stem}-${hash}`
}

/** Explains why a file could not be written, without system error codes. */
export function saveProblem(err: unknown): string {
  const { code, message } = err as NodeJS.ErrnoException
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'you do not have permission to change files in this folder.'
  if (code === 'ENOSPC') return 'the disk is full.'
  if (code === 'ENOENT') return 'its folder no longer exists.'
  return message
}

function hashOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function safeRealpathSync(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

export class Project {
  readonly root: string
  settings: ProjectSettings = { ...DEFAULT_SETTINGS }
  private watcher?: FSWatcher
  private debounce = new Map<string, NodeJS.Timeout>()
  /** Files the app wrote recently (with the bytes, for text), so their change events are not echoed back. */
  private ownWrites = new Map<string, { at: number; hash?: string }>()

  constructor(root: string) {
    this.root = safeRealpathSync(path.resolve(root))
  }

  get name(): string {
    return path.basename(this.root)
  }

  get metaDir(): string {
    return path.join(this.root, META_DIR)
  }

  get buildDir(): string {
    return path.join(this.metaDir, 'build')
  }

  /** Namespaced build output directory for a specific document so multiple `main.tex` files never collide. */
  buildDirFor(mainFile: string): string {
    return path.join(this.buildDir, buildNamespace(mainFile))
  }

  async load(): Promise<void> {
    // Builds write into this folder and "clear cache" deletes from it, so it must really be here.
    if ((await fs.lstat(this.metaDir).catch(() => null))?.isSymbolicLink()) {
      throw new Error(`This folder cannot be opened because its ${META_DIR} folder is a link to somewhere else.`)
    }
    try {
      await fs.mkdir(this.metaDir, { recursive: true })
      // Keep build output out of git without touching the user's own .gitignore.
      await atomicWriteFile(path.join(this.metaDir, '.gitignore'), '*\n')
    } catch {
      // A read-only folder can still be read; compiling and saving explain the problem themselves.
    }
    try {
      const raw = await fs.readFile(path.join(this.metaDir, SETTINGS_FILE), 'utf8')
      this.settings = sanitizeSettings(JSON.parse(raw))
    } catch {
      this.settings = { ...DEFAULT_SETTINGS, mainFile: (await this.detectMainFile()) ?? 'main.tex' }
      await this.saveSettings(this.settings).catch(() => {})
    }
  }

  async saveSettings(settings: ProjectSettings): Promise<ProjectSettings> {
    this.settings = { ...DEFAULT_SETTINGS, ...settings }
    await atomicWriteFile(path.join(this.metaDir, SETTINGS_FILE), JSON.stringify(this.settings, null, 2) + '\n')
    return this.settings
  }

  async info(): Promise<ProjectInfo> {
    const tree = await this.readTree()
    return { root: this.root, name: this.name, settings: this.settings, tree, texFiles: collectTex(tree) }
  }

  /** Resolves a project-relative path and refuses anything (including symlinks) that escapes the root. */
  resolve(rel: string): string {
    const full = path.resolve(this.root, rel)
    if (full !== this.root && !full.startsWith(this.root + path.sep)) {
      throw new Error(`Path is outside the project: ${rel}`)
    }
    // Verify the deepest existing path component does not resolve via symlink outside project root.
    let probe = full
    while (true) {
      try {
        const real = realpathSync(probe)
        if (real !== this.root && !real.startsWith(this.root + path.sep)) {
          throw new Error(`Path escapes project via symlink: ${rel}`)
        }
        break
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          const parent = path.dirname(probe)
          if (parent === probe) break
          probe = parent
          continue
        }
        throw err
      }
    }
    return full
  }

  relative(full: string): string {
    return path.relative(this.root, full).split(path.sep).join('/')
  }

  /**
   * Atomically writes a project file in its existing encoding, without echoing the change back.
   * Returns 'conflict' without writing if the file no longer contains `base`.
   */
  async writeFileAtomic(rel: string, content: string, base?: string): Promise<'saved' | 'conflict'> {
    const full = this.resolve(rel)
    try {
      const bytes = await encodeLike(full, content, base)
      if (!bytes) return 'conflict'
      this.markOwnWrite(rel, bytes)
      await atomicWriteFile(full, bytes)
      return 'saved'
    } catch (err) {
      throw new Error(`Could not save "${rel}": ${saveProblem(err)}`)
    }
  }

  async readTree(dir = this.root, visited = new Set<string>([this.root])): Promise<FileNode[]> {
    let dirents
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return []
    }
    const entries = dirents.filter((d) => !HIDDEN.has(d.name) && !d.name.startsWith('.') && !d.name.startsWith(TMP_PREFIX))
    const resolved = await mapLimit(entries, 12, async (d): Promise<FileNode | null> => {
      const full = path.join(dir, d.name)
      try {
        if (d.isSymbolicLink()) {
          const real = await fs.realpath(full)
          if (real !== this.root && !real.startsWith(this.root + path.sep)) return null
          const stat = await fs.stat(real)
          if (stat.isDirectory()) {
            if (visited.has(real)) return null
            const nextVisited = new Set(visited)
            nextVisited.add(real)
            return { name: d.name, path: this.relative(full), type: 'dir', children: await this.readTree(full, nextVisited) }
          }
          if (stat.isFile() && !AUX_EXT.test(d.name)) {
            return { name: d.name, path: this.relative(full), type: 'file' }
          }
          return null
        }
        if (d.isDirectory()) {
          const real = await fs.realpath(full).catch(() => full)
          if (visited.has(real)) return null
          const nextVisited = new Set(visited)
          nextVisited.add(real)
          return { name: d.name, path: this.relative(full), type: 'dir', children: await this.readTree(full, nextVisited) }
        }
        if (d.isFile() && !AUX_EXT.test(d.name)) {
          return { name: d.name, path: this.relative(full), type: 'file' }
        }
      } catch {
        // Broken symlink or unreadable entry: skip gracefully.
      }
      return null
    })
    const nodes = resolved.filter((n): n is FileNode => n !== null)
    return nodes.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === 'dir' ? -1 : 1))
  }

  async detectMainFile(): Promise<string | undefined> {
    const texFiles = collectTex(await this.readTree())
    const candidates: string[] = []
    await mapLimit(texFiles, 12, async (f) => {
      try {
        const head = (await fs.readFile(this.resolve(f), 'utf8')).slice(0, 20000)
        if (/^[^%\n]*\\documentclass\b(?!.*\{subfiles\})/m.test(head)) candidates.push(f)
      } catch {
        // Unreadable files are simply not candidates.
      }
    })
    const preferred = ['main.tex', 'thesis.tex', 'paper.tex', 'report.tex', 'document.tex']
    candidates.sort((a, b) => {
      const pa = preferred.indexOf(a),
        pb = preferred.indexOf(b)
      if (pa !== pb) return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb)
      return a.split('/').length - b.split('/').length || a.localeCompare(b)
    })
    return candidates[0] ?? texFiles[0]
  }

  markOwnWrite(rel: string, bytes?: Uint8Array): void {
    const now = Date.now()
    const normalized = rel.split(path.sep).join('/')
    this.ownWrites.set(normalized, { at: now, hash: bytes && hashOf(bytes) })
    // Prune stale entries so ownWrites stays bounded in long-running sessions.
    if (this.ownWrites.size > 32) {
      for (const [k, { at }] of this.ownWrites) {
        if (now - at > OWN_WRITE_PRUNE_MS) this.ownWrites.delete(k)
      }
    }
  }

  isOwnWrite(rel: string): boolean {
    const normalized = rel.split(path.sep).join('/')
    const at = this.ownWrites.get(normalized)?.at
    if (at === undefined) return false
    if (Date.now() - at < OWN_WRITE_TTL_MS) return true
    this.ownWrites.delete(normalized)
    return false
  }

  /** True if someone else changed a file right after the app wrote it. */
  private async changedSinceOwnWrite(rel: string): Promise<boolean> {
    const hash = this.ownWrites.get(rel)?.hash
    if (!hash) return false
    const bytes = await fs.readFile(this.resolve(rel)).catch(() => null)
    return bytes !== null && hashOf(bytes) !== hash
  }

  watch(onChange: (e: FsChangeEvent) => void): void {
    const renamed = new Set<string>()
    try {
      this.watcher = watch(this.root, { recursive: true }, (event, filename) => {
        if (!filename) return
        const rel = filename.split(path.sep).join('/')
        const base = path.posix.basename(rel)
        if (base.startsWith(TMP_PREFIX)) return
        const top = rel.split('/')[0]
        if (top === META_DIR || top === '.git' || top === 'node_modules') return
        const own = this.isOwnWrite(rel)
        const key = own ? `own:${rel}` : event === 'rename' ? '__tree__' : rel
        if (key === '__tree__') renamed.add(rel)
        clearTimeout(this.debounce.get(key))
        this.debounce.set(
          key,
          setTimeout(() => {
            this.debounce.delete(key)
            if (own) {
              void this.changedSinceOwnWrite(rel).then((changed) => changed && onChange({ kind: 'file', path: rel }))
              return
            }
            if (event === 'rename') {
              onChange({ kind: 'tree', paths: [...renamed] })
              renamed.clear()
              return
            }
            onChange({ kind: 'file', path: rel })
          }, 150)
        )
      })
      this.watcher.on('error', (err) => {
        console.warn('[watcher]', err.message)
      })
    } catch (err) {
      console.warn('[watcher] could not start:', (err as Error).message)
    }
  }

  close(): void {
    this.watcher?.close()
    this.watcher = undefined
    for (const t of this.debounce.values()) clearTimeout(t)
    this.debounce.clear()
    this.ownWrites.clear()
  }
}

function collectTex(nodes: FileNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.type === 'dir') collectTex(n.children ?? [], out)
    else if (n.name.endsWith('.tex')) out.push(n.path)
  }
  return out
}
