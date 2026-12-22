import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { GitChange, GitStatus } from '../shared/types.ts'
import { atomicWriteFile } from './project.ts'
import { findExecutable, runTool } from './tools.ts'

/** Shows files as they are, without converter programs. */
const PLAIN_DIFF = ['--no-ext-diff', '--no-textconv']
const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

async function runGit(root: string, args: string[], timeout = 30_000) {
  return runTool('git', ['--literal-pathspecs', '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], { cwd: root, timeout })
}

async function git(root: string, args: string[], timeout = 30_000): Promise<string> {
  const { stdout, stderr, code } = await runGit(root, args, timeout)
  if (code !== 0) throw new Error((stderr || stdout).trim() || `git ${args[0]} failed`)
  return stdout
}

async function hasHead(root: string): Promise<boolean> {
  const res = await runGit(root, ['rev-parse', '--verify', 'HEAD'])
  return res.code === 0
}

/** Whether the last commit contains this file. */
async function inHead(root: string, file: string): Promise<boolean> {
  return (await runGit(root, ['cat-file', '-e', `HEAD:./${file}`])).code === 0
}

/** The old name of a staged rename, which git reports only alongside the new one. */
async function renamedFrom(root: string, file: string): Promise<string | undefined> {
  const { changes } = await gitStatus(root)
  return changes.find((c) => c.path === file)?.from
}

/** Parses `git status --porcelain=v1 -z -b`, where names are never quoted and a rename is followed by its old name. */
export function parseStatus(output: string): { head: string; entries: GitChange[] } {
  const fields = output.split('\0')
  const head = fields[0]?.startsWith('## ') ? fields.shift()!.slice(3) : ''
  const entries: GitChange[] = []
  for (let i = 0; i < fields.length; i++) {
    if (!fields[i]) continue
    const status = fields[i].slice(0, 2)
    const entry: GitChange = { status, path: fields[i].slice(3) }
    if (/[RC]/.test(status)) entry.from = fields[++i]
    entries.push(entry)
  }
  return { head, entries }
}

export async function gitStatus(root: string): Promise<GitStatus> {
  const empty: GitStatus = { available: false, isRepo: false, changes: [], commits: [], hasRemote: false, ahead: 0, behind: 0 }
  if (!findExecutable('git')) return empty
  const inside = await runGit(root, ['rev-parse', '--show-toplevel'])
  if (inside.code !== 0) return { ...empty, available: true }

  const status = await git(root, ['status', '--porcelain=v1', '-z', '-b', '--untracked-files=all', '--', '.'])
  const { head, entries } = parseStatus(status)
  const branch = head.replace(/^No commits yet on /, '').split('...')[0].trim()
  const ahead = Number(/ahead (\d+)/.exec(head)?.[1] ?? 0)
  const behind = Number(/behind (\d+)/.exec(head)?.[1] ?? 0)
  // Porcelain paths are relative to the repository root, which may be above the project folder.
  const prefix = (await git(root, ['rev-parse', '--show-prefix'])).replace(/\n$/, '')
  const inProject = (p: string) => (p.startsWith(prefix) ? p.slice(prefix.length) : p)
  const changes = entries
    .map((c) => ({ ...c, path: inProject(c.path), ...(c.from !== undefined && { from: inProject(c.from) }) }))
    .filter((c) => !c.path.startsWith('.underleaf/'))

  const log = await runGit(root, ['log', '-n', '40', '--format=%H%x1f%s%x1f%an%x1f%at'])
  const commits =
    log.code === 0
      ? log.stdout
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const [hash, subject, author, date] = l.split('\x1f')
            return { hash, subject, author, date: Number(date) * 1000 }
          })
      : []
  const remotes = await runGit(root, ['remote'])
  return { available: true, isRepo: true, branch, changes, commits, hasRemote: remotes.stdout.trim().length > 0, ahead, behind }
}

export async function gitInit(root: string): Promise<void> {
  await git(root, ['init'])
}

export async function gitCommit(root: string, message: string): Promise<void> {
  if (!message.trim()) throw new Error('Write a short message describing the changes.')
  const stagedNames = async (...paths: string[]) =>
    (await runGit(root, ['diff', '--cached', '--name-only', '--no-relative', '-z', ...paths])).stdout.split('\0').filter(Boolean)
  const staged = await stagedNames('--', '.')
  // The project may be a folder inside a larger repository.
  const elsewhere = (await stagedNames()).filter((f) => !staged.includes(f))
  if (elsewhere.length) {
    throw new Error(`This repository also has staged changes outside the project (${elsewhere.slice(0, 3).join(', ')}). Commit or unstage them first.`)
  }
  if (!staged.length) {
    await git(root, ['add', '-A', '--', '.'])
  }
  await git(root, ['commit', '-m', message])
}

export async function gitStage(root: string, file: string): Promise<void> {
  await git(root, ['add', '--', file])
}

export async function gitUnstage(root: string, file: string): Promise<void> {
  const from = await renamedFrom(root, file)
  if (await hasHead(root)) {
    await git(root, ['reset', '-q', 'HEAD', '--', file, ...(from ? [from] : [])])
  } else {
    await git(root, ['rm', '--cached', '--', file])
  }
}

/** Reverts a file to the last commit, or removes it if it was never committed. The discarded version goes to the Trash. */
export async function gitDiscard(root: string, file: string, trash: (abs: string) => Promise<void>): Promise<void> {
  const abs = path.resolve(root, file)
  const trashCurrent = async () => {
    if (await fs.lstat(abs).catch(() => null)) await trash(abs)
  }
  if (await inHead(root, file)) {
    await trashCurrent()
    await git(root, ['checkout', 'HEAD', '--', file])
    return
  }
  const from = await renamedFrom(root, file)
  const tracked = await runGit(root, ['ls-files', '--error-unmatch', '--', file])
  if (tracked.code === 0) await git(root, ['rm', '-q', '--cached', '-f', '--', file])
  await trashCurrent()
  if (from && (await inHead(root, from))) await git(root, ['checkout', 'HEAD', '--', from])
}

export async function gitIgnorePattern(root: string, pattern: string): Promise<void> {
  const p = path.join(root, '.gitignore')
  const existing = await fs.readFile(p, 'utf8').catch(() => '')
  const lines = existing.split(/\r?\n/)
  if (lines.some((l) => l.trim() === pattern.trim())) return
  const next = (existing && !existing.endsWith('\n') ? existing + '\n' : existing) + pattern.trim() + '\n'
  await atomicWriteFile(p, next)
}

export async function gitDiff(root: string, file: string): Promise<string> {
  const tracked = await runGit(root, ['ls-files', '--error-unmatch', '--', file])
  if (tracked.code !== 0) {
    // New untracked files have no diff against HEAD; show their whole content as added.
    const { stdout } = await runGit(root, ['diff', ...PLAIN_DIFF, '--no-index', '--', '/dev/null', file])
    return stdout
  }
  if (!(await hasHead(root))) {
    // 0-commit repo: diff staged/working file against git's empty tree.
    const { stdout } = await runGit(root, ['diff', ...PLAIN_DIFF, EMPTY_TREE_HASH, '--', file])
    return stdout
  }
  return git(root, ['diff', ...PLAIN_DIFF, 'HEAD', '--', file])
}

export async function gitPush(root: string): Promise<string> {
  const { stdout, stderr, code } = await runGit(root, ['push'], 120_000)
  if (code !== 0) throw new Error(stderr.trim() || 'git push failed')
  return (stdout + stderr).trim()
}

export async function gitPull(root: string): Promise<string> {
  const { stdout, stderr, code } = await runGit(root, ['pull', '--ff-only'], 120_000)
  if (code !== 0) throw new Error(stderr.trim() || 'git pull failed')
  return (stdout + stderr).trim()
}
