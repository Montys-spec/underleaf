import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CompileRunner, parseCompileStage, parseRecorder, previewPdfPath, resolveTarget } from '../src/main/compiler.ts'
import { Project } from '../src/main/project.ts'
import { findExecutable } from '../src/main/tools.ts'
import type { CompileResult } from '../src/shared/types.ts'

const noTex = findExecutable('latexmk') ? false : 'latexmk is not installed'

test('resolveTarget handles auto vs main mode, subfiles, and inputted fontspec preambles', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'underleaf-comp-'))
  try {
    await fs.mkdir(path.join(root, 'chapters'), { recursive: true })
    await fs.writeFile(path.join(root, 'preamble.tex'), '\\usepackage{fontspec}\n\\newcommand{\\R}{\\mathbb{R}}\n')
    await fs.writeFile(path.join(root, 'main.tex'), '\\documentclass{report}\n\\input{preamble}\n\\begin{document}\nHi\n\\end{document}\n')
    await fs.writeFile(
      path.join(root, 'chapters', 'ch1.tex'),
      '\\documentclass[../main.tex]{subfiles}\n\\begin{document}\n\\chapter{One}\n\\end{document}\n'
    )
    await fs.writeFile(
      path.join(root, 'standalone.tex'),
      '% !TEX program = lualatex\n\\documentclass{article}\n\\begin{document}\nSolo\n\\end{document}\n'
    )

    const proj = new Project(root)
    proj.settings = { mainFile: 'main.tex', compiler: 'pdflatex', compileTargetMode: 'auto' }

    // Subfile resolves to ../main.tex and upgrades to xelatex because preamble.tex uses fontspec.
    assert.deepEqual(await resolveTarget(proj, 'chapters/ch1.tex'), { mainFile: 'main.tex', compiler: 'xelatex' })

    // Standalone open file builds itself in 'auto' mode with its magic program.
    assert.deepEqual(await resolveTarget(proj, 'standalone.tex'), { mainFile: 'standalone.tex', compiler: 'lualatex' })

    // In 'main' mode, always builds project.settings.mainFile regardless of active standalone file.
    proj.settings.compileTargetMode = 'main'
    assert.deepEqual(await resolveTarget(proj, 'standalone.tex'), { mainFile: 'main.tex', compiler: 'xelatex' })

    // 'auto' compiler mode: pdflatex for plain docs, xelatex for fontspec preambles, magic comment override.
    await fs.writeFile(path.join(root, 'plain.tex'), '\\documentclass{article}\n\\begin{document}\nPlain\n\\end{document}\n')
    proj.settings = { mainFile: 'plain.tex', compiler: 'auto', compileTargetMode: 'auto' }
    assert.deepEqual(await resolveTarget(proj, 'plain.tex'), { mainFile: 'plain.tex', compiler: 'pdflatex' })
    assert.deepEqual(await resolveTarget(proj, 'standalone.tex'), { mainFile: 'standalone.tex', compiler: 'lualatex' })
    proj.settings.mainFile = 'main.tex'
    assert.deepEqual(await resolveTarget(proj, 'chapters/ch1.tex'), { mainFile: 'main.tex', compiler: 'xelatex' })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('parseCompileStage extracts live latexmk stages', () => {
  assert.deepEqual(parseCompileStage("Run number 1 of rule 'pdflatex'"), { stage: 'pdfLaTeX · pass 1' })
  assert.deepEqual(parseCompileStage("Run number 2 of rule 'xelatex'"), { stage: 'XeLaTeX · pass 2' })
  assert.deepEqual(parseCompileStage("Run number 1 of rule 'biber main'"), { stage: 'Biber' })
  assert.deepEqual(parseCompileStage("Running 'bibtex main.aux'"), { stage: 'BibTeX' })
  assert.deepEqual(parseCompileStage("Run number 1 of rule 'cusdep glo gls makeglossaries'"), { stage: 'Glossaries' })
  assert.equal(parseCompileStage('Some unrelated log line'), null)
})

async function withDocument(fn: (p: Project, write: (text: string) => Promise<void>, build: () => Promise<CompileResult>) => Promise<void>): Promise<void> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'underleaf-build-')))
  try {
    const project = new Project(root)
    await project.load()
    const write = (text: string) => fs.writeFile(path.join(root, 'main.tex'), text)
    await fn(project, write, () => new CompileRunner().compile(project, 'main.tex'))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}
const doc = (body: string) => `\\documentclass{article}\\begin{document}${body}\\end{document}\n`

test('a fatal error keeps the last good PDF, and failures always say something', { skip: noTex }, async () => {
  await withDocument(async (project, write, build) => {
    await write(doc('Good'))
    const good = await build()
    assert.equal(good.status, 'success')
    assert.deepEqual(good.inputs, ['main.tex'])
    const preview = previewPdfPath(project.buildDirFor('main.tex'), 'main.tex')
    assert.equal(good.pdfPath, preview)
    const bytes = await fs.readFile(preview)

    await write(doc('\\textbf{never closed'))
    const broken = await build()
    assert.deepEqual([broken.status, broken.hasPdf, broken.pdfOutdated], ['failure', false, true])
    assert.deepEqual(await fs.readFile(preview), bytes)
    const cause = broken.entries.find((e) => e.level === 'error')
    assert.deepEqual([cause?.file, cause?.line], ['main.tex', 1])
    assert.ok(cause?.hint)

    // Reported as "main.tex:1:  ==> Fatal error" instead of "!  ==> Fatal error".
    await write(`\\documentclass{article}\\usepackage{nosuchpackage}\\begin{document}Hi\\end{document}\n`)
    const missing = await build()
    assert.deepEqual([missing.status, missing.hasPdf, missing.pdfOutdated], ['failure', false, true])

    await write(doc(''))
    const empty = await build()
    assert.equal(empty.status, 'failure')
    assert.ok(empty.entries.some((e) => e.level === 'error' && /empty/.test(e.message)))
  })
})

test('draft builds succeed, and the next full build resolves references again', { skip: noTex }, async () => {
  await withDocument(async (project, write, build) => {
    await write(doc('\\tableofcontents\\section{One}\\label{a}See \\ref{b}.\\section{Two}\\label{b}See \\ref{a}.'))
    project.settings.draftMode = true
    assert.equal((await build()).status, 'success')
    project.settings.draftMode = false
    const full = await build()
    assert.equal(full.status, 'success')
    assert.ok(!full.entries.some((e) => /undefined|rerun/i.test(e.message)), JSON.stringify(full.entries))
  })
})

test('stopping before latexmk has started still cancels the build', { skip: noTex }, async () => {
  await withDocument(async (project, write) => {
    await write(doc('Hi'))
    const runner = new CompileRunner()
    const run = runner.compile(project, 'main.tex')
    await runner.stopAndWait()
    assert.equal((await run).status, 'cancelled')
  })
})

test('parseRecorder lists only the project files a build read', () => {
  const fls = 'PWD /p/thesis\nINPUT /usr/local/texlive/article.cls\nINPUT main.tex\nINPUT ./ch/one.tex\nINPUT ../shared/fig.pdf\nINPUT /p/.underleaf/build/x/main.aux\nINPUT main.tex\nOUTPUT main.log\n'
  assert.deepEqual(parseRecorder(fls, '/p'), ['thesis/main.tex', 'thesis/ch/one.tex', 'shared/fig.pdf'])
})

test('a project that cannot be written to says so instead of failing with a system error', async () => {
  await withDocument(async (project, write, build) => {
    await write(doc('Hi'))
    await fs.rm(path.join(project.root, '.underleaf'), { recursive: true, force: true })
    await fs.chmod(project.root, 0o555)
    try {
      const res = await build()
      assert.equal(res.status, 'failure')
      assert.match(res.entries[0].message, /cannot be made because nothing can be written/)
      assert.doesNotMatch(res.entries[0].message, /EACCES/)
    } finally {
      await fs.chmod(project.root, 0o755)
    }
  })
})
