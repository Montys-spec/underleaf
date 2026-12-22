import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gitStatus, parseStatus } from '../src/main/git.ts'
import { Project } from '../src/main/project.ts'
import { replaceInProject } from '../src/main/projectTools.ts'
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
      { status: 'R ', path: 'neu b.tex' },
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
