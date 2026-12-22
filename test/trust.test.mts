import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CompileRunner, latexmkArgs } from '../src/main/compiler.ts'
import { gitStatus } from '../src/main/git.ts'
import { Project, sanitizeSettings } from '../src/main/project.ts'
import { findExecutable, runTool } from '../src/main/tools.ts'
import { gitCommands, projectBuildScript, TrustStore, withoutProjectScript } from '../src/main/trust.ts'

const noTex = findExecutable('latexmk') ? false : 'latexmk is not installed'
const DOC = '\\documentclass{article}\\begin{document}Hi\\end{document}\n'

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'underleaf-trust-')))
  try {
    await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

test('a project latexmkrc runs only after exactly that content was allowed', { skip: noTex }, async () => {
  await withDir(async (dir) => {
    const root = path.join(dir, 'project')
    const marker = path.join(dir, 'ran')
    await fs.mkdir(root)
    await fs.writeFile(path.join(root, 'main.tex'), DOC)
    await fs.writeFile(path.join(root, '.latexmkrc'), `open(F, '>', '${marker}'); close(F);\n`)
    const project = new Project(root)
    await project.load()
    const store = new TrustStore(path.join(dir, 'trusted.json'))
    const build = () => new CompileRunner().compile(project, 'main.tex', false, undefined, async (s) => (await store.get(root)).rc === s.hash)

    const first = await build()
    assert.equal(first.status, 'success')
    assert.equal(first.blockedScript?.file, '.latexmkrc')
    assert.ok(!existsSync(marker))

    await store.grant(root, { rc: first.blockedScript!.hash })
    assert.equal((await build()).blockedScript, undefined)
    assert.ok(existsSync(marker))

    // A changed script has to be allowed again; a new store reads the saved decision.
    await fs.appendFile(path.join(root, '.latexmkrc'), '# changed\n')
    const changed = await projectBuildScript(root)
    assert.notEqual((await new TrustStore(path.join(dir, 'trusted.json')).get(root)).rc, changed?.hash)
  })
})

test('hostile file names never reach latexmk as options or shell commands', async () => {
  const args = latexmkArgs(sanitizeSettings({}), 'pdflatex', '/out', '-pdflatex=touch X;.tex')
  assert.equal(args.at(-1), './-pdflatex=touch X;.tex')
  assert.ok(!args.includes('-shell-escape'))
  await withDir(async (root) => {
    const name = 'b`touch X`.tex'
    await fs.writeFile(path.join(root, name), DOC)
    const project = new Project(root)
    await project.load()
    const res = await new CompileRunner().compile(project, name)
    assert.equal(res.status, 'failure')
    assert.match(res.entries[0].message, /cannot be compiled because the name contains/)
  })
})

test('settings from a project are checked, and a linked .underleaf folder is refused', async () => {
  assert.deepEqual(sanitizeSettings({ mainFile: 7, compiler: 'rm -rf', shellEscape: 'yes', draftMode: true, extra: 1 }), {
    mainFile: 'main.tex',
    compiler: 'auto',
    compileTargetMode: 'auto',
    shellEscape: false,
    draftMode: true
  })
  assert.equal(sanitizeSettings(null).mainFile, 'main.tex')
  await withDir(async (dir) => {
    await fs.mkdir(path.join(dir, 'elsewhere'))
    await fs.mkdir(path.join(dir, 'p'))
    await fs.symlink(path.join(dir, 'elsewhere'), path.join(dir, 'p', '.underleaf'))
    await assert.rejects(new Project(path.join(dir, 'p')).load(), /link to somewhere else/)
  })
})

test("the user's own latexmkrc still applies while the project's is skipped", async () => {
  await withDir(async (home) => {
    assert.deepEqual(await withoutProjectScript(home, ''), ['-norc'])
    await fs.writeFile(path.join(home, '.latexmkrc'), '')
    assert.deepEqual(await withoutProjectScript(home, ''), ['-norc', '-r', path.join(home, '.latexmkrc')])
  })
})

test('repositories that bring their own commands are recognised, ordinary ones are not', async () => {
  await withDir(async (root) => {
    const git = (...args: string[]) => runTool('git', args, { cwd: root })
    assert.equal(await gitCommands(root), null)
    await git('init', '-q')
    await git('config', 'user.name', 'x')
    await git('remote', 'add', 'origin', 'https://example.com/x.git')
    assert.equal(await gitCommands(root), null)

    // fsmonitor is switched off for every call, so it cannot run even without a prompt.
    await git('config', 'core.fsmonitor', `touch ${path.join(root, 'fsmonitor-ran')}`)
    await gitStatus(root)
    assert.ok(!existsSync(path.join(root, 'fsmonitor-ran')))

    await git('config', 'filter.x.clean', 'touch y')
    const one = await gitCommands(root)
    assert.deepEqual(one?.names, ['filter.x.clean'])
    await fs.writeFile(path.join(root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n')
    const two = await gitCommands(root)
    assert.deepEqual(two?.names, ['filter.x.clean', 'hook: pre-commit'])
    assert.notEqual(one?.hash, two?.hash)
  })
})
