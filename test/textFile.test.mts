import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gitCommit, gitDiscard, gitStage, gitStatus, gitUnstage, parseStatus } from '../src/main/git.ts'
import { Project } from '../src/main/project.ts'
import { replaceInProject, replaceInText } from '../src/main/projectTools.ts'
import { decodeText, encodeText, readTextFile } from '../src/main/textFile.ts'
import { runTool } from '../src/main/tools.ts'

async function withProject(fn: (p: Project, root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'underleaf-text-'))
  try {
    await fn(new Project(root), root)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

test('saving keeps latin1 files, CRLF line endings and byte-order marks as they were', async () => {
  await withProject(async (p, root) => {
    const file = path.join(root, 'alt.tex')
    await fs.writeFile(file, Buffer.from('Gr\xfc\xdfe\r\nZ\xfcrich \x80\r\n', 'latin1'))
    const text = await readTextFile(file)
    assert.equal(text, 'Grüße\r\nZürich €\r\n')
    await p.writeFileAtomic('alt.tex', 'Grüße an alle\nZürich €\n')
    assert.deepEqual(await fs.readFile(file), Buffer.from('Gr\xfc\xdfe an alle\r\nZ\xfcrich \x80\r\n', 'latin1'))

    await fs.writeFile(path.join(root, 'bom.tex'), '\uFEFFä\n')
    assert.equal(await readTextFile(path.join(root, 'bom.tex')), 'ä\n')
    await p.writeFileAtomic('bom.tex', 'äö\n')
    assert.equal(await fs.readFile(path.join(root, 'bom.tex'), 'utf8'), '\uFEFFäö\n')
  })
})

test('every byte survives a latin1 round trip, and characters it lacks switch the file to UTF-8', () => {
  const all = Uint8Array.from({ length: 256 }, (_, i) => i).filter((b) => b !== 13)
  const { text, format } = decodeText(all)
  assert.equal(format.encoding, 'windows-1252')
  assert.deepEqual([...encodeText(text, format)], [...all])
  assert.equal(Buffer.from(encodeText('é → ω', format)).toString('utf8'), 'é → ω')
})

test('replace-all does not damage latin1 files', async () => {
  await withProject(async (p, root) => {
    await fs.writeFile(path.join(root, 'a.tex'), Buffer.from('M\xfcller foo', 'latin1'))
    const res = await replaceInProject(p, { query: 'foo', regex: false, caseSensitive: true, wholeWord: false }, 'bar')
    assert.equal(res.replacements, 1)
    assert.deepEqual(await fs.readFile(path.join(root, 'a.tex')), Buffer.from('M\xfcller bar', 'latin1'))
  })
})

test('saving through a symbolic link keeps the link and the file permissions', async () => {
  await withProject(async (p, root) => {
    await fs.mkdir(path.join(root, 'shared'))
    await fs.writeFile(path.join(root, 'shared', 'real.tex'), 'old', { mode: 0o600 })
    await fs.symlink('shared/real.tex', path.join(root, 'link.tex'))
    await p.writeFileAtomic('link.tex', 'new')
    assert.ok((await fs.lstat(path.join(root, 'link.tex'))).isSymbolicLink())
    assert.equal(await fs.readFile(path.join(root, 'shared', 'real.tex'), 'utf8'), 'new')
    assert.equal((await fs.stat(path.join(root, 'shared', 'real.tex'))).mode & 0o777, 0o600)
  })
})

test('a failed save explains the problem in plain words', async () => {
  await withProject(async (p) => {
    await assert.rejects(p.writeFileAtomic('gone/a.tex', 'x'), /Could not save "gone\/a\.tex": its folder no longer exists\./)
  })
})

test('git status reads names with spaces, umlauts, arrows and renames', async () => {
  assert.deepEqual(parseStatus('## main...origin/main [ahead 1]\0R  neu b.tex\0alt a.tex\0?? x -> y.tex\0'), {
    head: 'main...origin/main [ahead 1]',
    entries: [
      { status: 'R ', path: 'neu b.tex', from: 'alt a.tex' },
      { status: '??', path: 'x -> y.tex' }
    ]
  })
  await withProject(async (_p, root) => {
    await runTool('git', ['init', '-q'], { cwd: root })
    await fs.mkdir(path.join(root, 'mein Projekt'))
    await fs.writeFile(path.join(root, 'mein Projekt', 'Übung "eins".tex'), 'x')
    const st = await gitStatus(path.join(root, 'mein Projekt'))
    assert.deepEqual(st.changes, [{ status: '??', path: 'Übung "eins".tex' }])
  })
})

test('a file changed by someone else is never overwritten by a save', async () => {
  await withProject(async (p, root) => {
    const file = path.join(root, 'main.tex')
    await fs.writeFile(file, 'one\r\ntwo\r\n')
    assert.equal(await p.writeFileAtomic('main.tex', 'one\ntwo!\n', 'one\ntwo\n'), 'saved')
    await fs.writeFile(file, 'from a co-author')
    assert.equal(await p.writeFileAtomic('main.tex', 'one\ntwo!!\n', 'one\ntwo!\n'), 'conflict')
    assert.equal(await fs.readFile(file, 'utf8'), 'from a co-author')
    assert.equal(await p.writeFileAtomic('main.tex', 'mine'), 'saved')
    await assert.rejects(fs.chmod(file, 0o444).then(() => p.writeFileAtomic('main.tex', 'x')), /permission/)
  })
})

test('the watcher reports an outside change made right after the app saved, but not the save itself', async () => {
  await withProject(async (p, root) => {
    await fs.writeFile(path.join(root, 'main.tex'), 'a')
    await new Promise((r) => setTimeout(r, 300))
    let events: string[] = []
    p.watch((e) => events.push(e.kind === 'file' ? e.path : 'tree'))
    try {
      await new Promise((r) => setTimeout(r, 200))
      events = []
      await p.writeFileAtomic('main.tex', 'b')
      await new Promise((r) => setTimeout(r, 500))
      assert.equal(events.join(), '')
      await fs.writeFile(path.join(root, 'main.tex'), 'outside')
      await new Promise((r) => setTimeout(r, 600))
      assert.ok(events.includes('main.tex'))
    } finally {
      p.close()
    }
  })
})

test('regex replace changes exactly what the line-by-line search shows', () => {
  const re = (query: string) => ({ query, regex: true, caseSensitive: true, wholeWord: false })
  assert.deepEqual(replaceInText('\\emph{one\ntwo} {x}', re('\\{[^}]*'), '{Z'), { text: '\\emph{Z\ntwo} {Z}', count: 2 })
  assert.equal(replaceInText('a  b\n\nc', re('\\s+'), ' ').text, 'a b\n\nc')
  assert.equal(replaceInText('%a\n%b', re('^%'), '').text, 'a\nb')
  assert.equal(replaceInText('a1b', re('\\d*'), 'N').text, 'aNb')
  assert.equal(replaceInText('ab', re('(?<x>a)(b)'), '$2$1$3').text, 'ba$3')
})

async function withRepo(fn: (root: string, git: (...args: string[]) => Promise<string>, trashed: string[]) => Promise<void>): Promise<void> {
  await withProject(async (_p, root) => {
    const git = async (...args: string[]) => (await runTool('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root })).stdout
    await git('init', '-q')
    await git('config', 'user.name', 't')
    await git('config', 'user.email', 't@example.com')
    await fn(root, git, [])
  })
}

test('discard trashes files that were never committed and restores committed ones', async () => {
  await withRepo(async (root, git, trashed) => {
    const write = (f: string, t: string) => fs.writeFile(path.join(root, f), t)
    const read = (f: string) => fs.readFile(path.join(root, f), 'utf8')
    const trash = async (abs: string) => {
      trashed.push(path.basename(abs))
      await fs.rm(abs)
    }
    // Staged, then edited, in a repository without commits: must end up in the Trash, not vanish.
    await write('thesis.tex', 'v1')
    await gitStage(root, 'thesis.tex')
    await write('thesis.tex', 'v2')
    await gitDiscard(root, 'thesis.tex', trash)
    assert.deepEqual(trashed, ['thesis.tex'])

    for (const f of ['ch1.tex', 'ch[1].tex', 'old.tex']) await write(f, `${f} long enough to be recognised as a rename`)
    await gitCommit(root, 'first')
    await write('ch1.tex', 'my edits')
    await write('ch[1].tex', 'other edits')
    await gitDiscard(root, 'ch[1].tex', trash)
    assert.equal(await read('ch1.tex'), 'my edits')
    assert.match(await read('ch[1].tex'), /^ch\[1\]/)

    await git('mv', 'old.tex', 'new name.tex')
    assert.equal((await gitStatus(root)).changes.find((c) => c.from)?.from, 'old.tex')
    await gitUnstage(root, 'new name.tex')
    assert.equal(await git('diff', '--cached', '--name-only'), '')
    await git('add', '-A')
    await gitDiscard(root, 'new name.tex', trash)
    assert.match(await read('old.tex'), /^old/)
    assert.deepEqual(trashed, ['thesis.tex', 'ch[1].tex', 'new name.tex'])
  })
})

test('commit refuses to include staged files from outside the project folder', async () => {
  await withRepo(async (root, git) => {
    await fs.mkdir(path.join(root, 'thesis'))
    await fs.writeFile(path.join(root, 'other.txt'), 'x')
    await fs.writeFile(path.join(root, 'thesis', 'a.tex'), 'x')
    await git('add', 'other.txt')
    await assert.rejects(gitCommit(path.join(root, 'thesis'), 'chapter'), /outside the project \(other\.txt\)/)
    await git('rm', '--cached', '-q', 'other.txt')
    await gitCommit(path.join(root, 'thesis'), 'chapter')
    assert.equal((await git('show', '--name-only', '--format=')).trim(), 'thesis/a.tex')
  })
})
