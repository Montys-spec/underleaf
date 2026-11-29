import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseCompileStage, resolveTarget } from '../src/main/compiler.ts'
import { Project } from '../src/main/project.ts'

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
