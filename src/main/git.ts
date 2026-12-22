import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { GitStatus } from '../shared/types.ts'
import { atomicWriteFile } from './project.ts'
import { findExecutable, runTool } from './tools.ts'

const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

async function runGit(root: string, args: string[], timeout = 30_000) {
  return runTool('git', ['-c', 'core.quotepath=false', ...args], { cwd: root, timeout })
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

/** Parses `git status --porcelain=v1 -z -b`, where names are never quoted and a rename is followed by its old name. */
export function parseStatus(output: string): { head: string; entries: { status: string; path: string }[] } {
  const fields = output.split('\0')
  const head = fields[0]?.startsWith('## ') ? fields.shift()!.slice(3) : ''
  const entries: { status: string; path: string }[] = []
  for (let i = 0; i < fields.length; i++) {
    if (!fields[i]) continue
    const status = fields[i].slice(0, 2)
    entries.push({ status, path: fields[i].slice(3) })
    if (/[RC]/.test(status)) i++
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
  const changes = entries
    .map((c) => ({ ...c, path: c.path.startsWith(prefix) ? c.path.slice(prefix.length) : c.path }))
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
  const staged = await runGit(root, ['diff', '--cached', '--name-only', '--', '.'])
  if (!staged.stdout.trim()) {
    await git(root, ['add', '-A', '--', '.'])
  }
  await git(root, ['commit', '-m', message])
}

export async function gitStage(root: string, file: string): Promise<void> {
  await git(root, ['add', '--', file])
}

export async function gitUnstage(root: string, file: string): Promise<void> {
  if (await hasHead(root)) {
    await git(root, ['reset', 'HEAD', '--', file])
  } else {
    await git(root, ['rm', '--cached', '--', file])
  }
}

export async function gitDiscard(root: string, file: string, trashUntracked?: (abs: string) => Promise<void>): Promise<void> {
  const tracked = await runGit(root, ['ls-files', '--error-unmatch', '--', file])
  if (tracked.code !== 0) {
    const abs = path.resolve(root, file)
    if (trashUntracked) await trashUntracked(abs)
    else await fs.unlink(abs)
    return
  }
  if (await hasHead(root)) {
    await git(root, ['checkout', 'HEAD', '--', file])
  } else {
    await git(root, ['rm', '-f', '--', file])
  }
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
    const { stdout } = await runGit(root, ['diff', '--no-index', '--', '/dev/null', file])
    return stdout
  }
  if (!(await hasHead(root))) {
    // 0-commit repo: diff staged/working file against git's empty tree.
    const { stdout } = await runGit(root, ['diff', EMPTY_TREE_HASH, '--', file])
    return stdout
  }
  return git(root, ['diff', 'HEAD', '--', file])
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
