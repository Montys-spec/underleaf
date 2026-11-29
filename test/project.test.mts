import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { atomicWriteFile, buildNamespace, Project, TMP_PREFIX } from '../src/main/project.ts'

async function mkTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

test('atomicWriteFile writes cleanly without leaving temp files behind', async () => {
  const dir = await mkTempDir('underleaf-proj-')
  try {
    const file = path.join(dir, 'main.tex')
    await atomicWriteFile(file, 'first')
    assert.equal(await fs.readFile(file, 'utf8'), 'first')
    await atomicWriteFile(file, 'second')
    assert.equal(await fs.readFile(file, 'utf8'), 'second')
    const names = await fs.readdir(dir)
    assert.ok(!names.some((n) => n.startsWith(TMP_PREFIX)))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('Project.resolve blocks path traversal and symlinks escaping project root', async () => {
  const root = await mkTempDir('underleaf-root-')
  const outside = await mkTempDir('underleaf-outside-')
  try {
    const secretFile = path.join(outside, 'secret.txt')
    await fs.writeFile(secretFile, 'secret')
    await fs.symlink(outside, path.join(root, 'escape-dir'))
    await fs.symlink(secretFile, path.join(root, 'escape-file.tex'))
    await fs.mkdir(path.join(root, 'chapters'))
    await fs.writeFile(path.join(root, 'chapters', 'ch1.tex'), 'ok')
    await fs.symlink(path.join(root, 'chapters', 'ch1.tex'), path.join(root, 'link-inside.tex'))

    const proj = new Project(root)
    assert.throws(() => proj.resolve('../outside.tex'), /outside the project/)
    assert.throws(() => proj.resolve('escape-file.tex'), /escapes project via symlink/)
    assert.throws(() => proj.resolve('escape-dir/secret.txt'), /escapes project via symlink/)
    assert.throws(() => proj.resolve('escape-dir/new-file.tex'), /escapes project via symlink/)
    assert.ok(proj.resolve('chapters/ch1.tex').startsWith(proj.root))
    assert.ok(proj.resolve('link-inside.tex').startsWith(proj.root))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(outside, { recursive: true, force: true })
  }
})

test('Project.readTree resists symlink cycles, skips outside symlinks and temp/aux files', async () => {
  const root = await mkTempDir('underleaf-tree-')
  const outside = await mkTempDir('underleaf-out2-')
  try {
    await fs.writeFile(path.join(outside, 'out.tex'), 'x')
    await fs.writeFile(path.join(root, 'main.tex'), '\\documentclass{article}')
    await fs.writeFile(path.join(root, 'main.aux'), 'aux')
    await fs.writeFile(path.join(root, `${TMP_PREFIX}123`), 'tmp')
    await fs.mkdir(path.join(root, 'sub'))
    await fs.writeFile(path.join(root, 'sub', 'ch1.tex'), 'hello')
    // Create a symlink cycle back to root and a symlink outside root.
    await fs.symlink(root, path.join(root, 'sub', 'loop'))
    await fs.symlink(outside, path.join(root, 'outside-link'))

    const proj = new Project(root)
    const tree = await proj.readTree()
    const names = tree.map((n) => n.name)
    assert.deepEqual(names, ['sub', 'main.tex'])
    const sub = tree.find((n) => n.name === 'sub')!
    assert.deepEqual(
      sub.children?.map((c) => c.name),
      ['ch1.tex']
    )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(outside, { recursive: true, force: true })
  }
})

test('Project.markOwnWrite tracks recent writes and buildDirFor namespaces per document', async () => {
  const root = await mkTempDir('underleaf-own-')
  try {
    const proj = new Project(root)
    proj.markOwnWrite('chapters/ch1.tex')
    assert.equal(proj.isOwnWrite('chapters/ch1.tex'), true)
    assert.equal(proj.isOwnWrite('chapters/ch2.tex'), false)

    const dirA = proj.buildDirFor('main.tex')
    const dirB = proj.buildDirFor('sub/main.tex')
    assert.notEqual(dirA, dirB)
    assert.equal(buildNamespace('main.tex'), buildNamespace('./main.tex'))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
