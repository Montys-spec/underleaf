import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { BuildScript, TrustGrant } from '../shared/types.ts'
import { atomicWriteFile } from './project.ts'
import { runTool } from './tools.ts'

/*
 * A LaTeX project can bring files that run programs: a latexmkrc is a Perl script, and
 * a shipped .git/config can name commands. Underleaf compiles as soon as a project opens,
 * so these only run after the user has allowed them. What was allowed is remembered on
 * this Mac, never inside the project, and only for the exact content that was approved.
 */

interface TrustEntry {
  rc?: string
  git?: string
  shellEscape?: boolean
}

const digest = (text: string): string => createHash('sha256').update(text).digest('hex')

export class TrustStore {
  private file: string
  private entries?: Record<string, TrustEntry>

  constructor(file: string) {
    this.file = file
  }

  private async load(): Promise<Record<string, TrustEntry>> {
    if (!this.entries) {
      const saved: unknown = await fs.readFile(this.file, 'utf8').then(JSON.parse).catch(() => null)
      this.entries = Object.assign(Object.create(null), saved && typeof saved === 'object' ? saved : {}) as Record<string, TrustEntry>
    }
    return this.entries
  }

  async get(root: string): Promise<TrustEntry> {
    return (await this.load())[root] ?? {}
  }

  async grant(root: string, grant: TrustGrant): Promise<void> {
    const entries = await this.load()
    entries[root] = { ...entries[root], ...grant }
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    await atomicWriteFile(this.file, JSON.stringify(entries, null, 2))
  }
}

/** The latexmk configuration in the folder a document is built from, which latexmk would run. */
export async function projectBuildScript(mainDir: string): Promise<BuildScript | null> {
  const found: { name: string; text: string }[] = []
  for (const name of ['latexmkrc', '.latexmkrc']) {
    const file = path.join(mainDir, name)
    if (!(await fs.stat(file).catch(() => null))) continue
    // A file that cannot be read still counts as present, so it is never run unseen.
    found.push({ name, text: await fs.readFile(file, 'utf8').catch(() => '(unreadable)') })
  }
  if (!found.length) return null
  return { file: found[0].name, hash: digest(JSON.stringify(found)) }
}

/** latexmk options that skip the project's configuration but keep the user's own. */
export async function withoutProjectScript(home = os.homedir(), configHome = process.env.XDG_CONFIG_HOME): Promise<string[]> {
  for (const rc of [path.join(configHome || path.join(home, '.config'), 'latexmk', 'latexmkrc'), path.join(home, '.latexmkrc')]) {
    if (await fs.access(rc).then(() => true, () => false)) return ['-norc', '-r', rc]
  }
  return ['-norc']
}

/** Settings through which a repository's own configuration can start programs. */
const GIT_COMMAND_KEY =
  /^(?:filter\..*\.(?:clean|smudge|process)|diff\..*\.(?:command|textconv)|diff\.external|merge\..*\.driver|core\.(?:sshcommand|hookspath|gitproxy|askpass|pager|editor|alternaterefscommand)|credential\..*|gpg\..*program|gpg\.program|remote\..*\.(?:uploadpack|receivepack|vcs|proxy)|include\.path|includeif\..*|sequence\.editor)$/i

/** Commands a repository would run on this Mac, or null when it brings none of its own. */
export async function gitCommands(root: string): Promise<{ names: string[]; hash: string } | null> {
  const cfg = await runTool('git', ['config', '--local', '--no-includes', '--list', '-z'], { cwd: root })
  if (cfg.code !== 0) return null
  const risky = cfg.stdout.split('\0').filter((entry) => GIT_COMMAND_KEY.test(entry.split('\n')[0]))
  const hooksDir = (await runTool('git', ['rev-parse', '--git-path', 'hooks'], { cwd: root })).stdout.replace(/\n$/, '')
  const hooksAbs = path.resolve(root, hooksDir)
  const hooks = (await fs.readdir(hooksAbs).catch(() => [])).filter((n) => !n.endsWith('.sample') && !n.startsWith('.')).sort()
  if (!risky.length && !hooks.length) return null
  const contents = await Promise.all(hooks.map((n) => fs.readFile(path.join(hooksAbs, n), 'utf8').catch(() => '')))
  return {
    names: [...risky.map((entry) => entry.split('\n')[0]), ...hooks.map((n) => `hook: ${n}`)],
    hash: digest(JSON.stringify([risky, hooks, contents]))
  }
}
