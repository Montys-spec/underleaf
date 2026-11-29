import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Project } from '../src/main/project.ts'
import {
  expandReplacement,
  parseTexcountOutput,
  projectOutline,
  projectPreambleContext,
  replaceInProject,
  searchProject
} from '../src/main/projectTools.ts'

test('expandReplacement handles $1-$99, $&, $$ and preserves literal math $10', () => {
  assert.equal(expandReplacement('[$1|$2]', 'ab', ['a', 'b']), '[a|b]')
  assert.equal(expandReplacement('wrap($&)', 'hello', []), 'wrap(hello)')
  assert.equal(expandReplacement('$$1 = $1', 'x', ['x']), '$1 = x')
  // With 0 capture groups, LaTeX math $10 must NOT be wiped out.
  assert.equal(expandReplacement('Price is $10', 'cost', []), 'Price is $10')
  // With 10 capture groups, $10 refers to group 10.
  const ten = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8', 'g9', 'TEN']
  assert.equal(expandReplacement('val=$10', 'm', ten), 'val=TEN')
})

test('searchProject uses dirty overrides and replaceInProject safely handles regex replacements', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'underleaf-tools-'))
  try {
    await fs.writeFile(path.join(root, 'main.tex'), 'Cost is foo and bar.\n')
    const proj = new Project(root)

    // Override replaces on-disk text without touching disk.
    const hits = await searchProject(proj, { query: 'unsaved', regex: false, caseSensitive: false, wholeWord: false }, { 'main.tex': 'An unsaved edit.\n' })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].file, 'main.tex')
    assert.equal(hits[0].matches[0].line, 1)

    // Regex replaceAll with literal $10 and $1 capture group.
    const rep = await replaceInProject(proj, { query: '(foo)', regex: true, caseSensitive: true, wholeWord: false }, '$1 = $$10')
    assert.equal(rep.replacements, 1)
    assert.equal(await fs.readFile(path.join(root, 'main.tex'), 'utf8'), 'Cost is foo = $10 and bar.\n')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('projectOutline follows \\input, \\include, \\subfile in reading order with cycle protection', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'underleaf-outline-'))
  try {
    await fs.mkdir(path.join(root, 'chapters'), { recursive: true })
    await fs.writeFile(
      path.join(root, 'main.tex'),
      [
        '\\documentclass{report}',
        '\\begin{document}',
        '\\chapter{Abstract}',
        '\\include{chapters/intro}',
        '\\subfile{chapters/methods}',
        '\\end{document}'
      ].join('\n')
    )
    await fs.writeFile(
      path.join(root, 'chapters', 'intro.tex'),
      ['\\chapter{Introduction}', '\\section{Motivation}', '\\input{chapters/cycle}'].join('\n')
    )
    // Mutual cycle back to intro.tex must terminate cleanly.
    await fs.writeFile(path.join(root, 'chapters', 'cycle.tex'), '\\subsection{Background}\n\\input{chapters/intro}\n')
    await fs.writeFile(path.join(root, 'chapters', 'methods.tex'), '\\chapter{Methods}\n\\section{Data}\n')

    const proj = new Project(root)
    proj.settings.mainFile = 'main.tex'
    const outline = await projectOutline(proj)
    assert.deepEqual(
      outline.map((o) => [o.file, o.level, o.title]),
      [
        ['main.tex', 1, 'Abstract'],
        ['chapters/intro.tex', 1, 'Introduction'],
        ['chapters/intro.tex', 2, 'Motivation'],
        ['chapters/cycle.tex', 3, 'Background'],
        ['chapters/methods.tex', 1, 'Methods'],
        ['chapters/methods.tex', 2, 'Data']
      ]
    )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('projectPreambleContext collects macros, graphicsPaths, language, and fontspec across preamble files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'underleaf-pre-'))
  try {
    await fs.mkdir(path.join(root, 'preamble'), { recursive: true })
    await fs.writeFile(
      path.join(root, 'main.tex'),
      ['\\documentclass{report}', '\\input{preamble/setup}', '\\graphicspath{{figs/}}', '\\begin{document}', 'Hi', '\\end{document}'].join('\n')
    )
    await fs.writeFile(
      path.join(root, 'preamble', 'setup.tex'),
      ['\\usepackage[british]{babel}', '\\usepackage{fontspec}', '\\newcommand{\\E}{\\mathbb{E}}', '\\DeclareMathOperator{\\Var}{Var}'].join('\n')
    )

    const proj = new Project(root)
    proj.settings.mainFile = 'main.tex'
    const ctx = await projectPreambleContext(proj)
    assert.equal(ctx.macros['\\E'], '\\mathbb{E}')
    assert.equal(ctx.macros['\\Var'], '\\operatorname{Var}')
    assert.deepEqual(ctx.graphicsPaths, ['figs/'])
    assert.equal(ctx.language, 'en_GB')
    assert.equal(ctx.needsUnicodeEngine, true)
    assert.deepEqual(ctx.files, ['main.tex', 'preamble/setup.tex'])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('parseTexcountOutput parses single-file and multi-file texcount summaries', () => {
  const proj = { relative: (p: string) => path.relative('/thesis', p).split(path.sep).join('/') }
  const multi = [
    '1200+15+30 (1/2/10/4) File: main.tex',
    '3400+40+80 (3/5/22/8) Included file: chapters/ch1.tex',
    '4600+55+110 (4/7/32/12) File(s) total: main.tex'
  ].join('\n')
  const res = parseTexcountOutput(multi, proj, '/thesis')
  assert.equal(res.words, 4600)
  assert.equal(res.headers, 55)
  assert.equal(res.captions, 110)
  assert.equal(res.mathInline, 32)
  assert.equal(res.mathDisplay, 12)
  assert.deepEqual(res.files, [
    { file: 'main.tex', words: 1200 },
    { file: 'chapters/ch1.tex', words: 3400 }
  ])
})
