import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blockExclusions, countProseWords, proseWords, proseWordTokens } from '../src/shared/spellScan.ts'
import { compileHints, documentLanguage, extractPreambleInfo, findLabels, findLatexFoldEndLine, findOutline, parseBibEntries, plainTitle } from '../src/shared/texScan.ts'

const words = (line: string) => proseWords(line).map(([s, e]) => line.slice(s, e))

test('spell scanning skips commands, identifiers, math and comments', () => {
  assert.deepEqual(words('See \\cref{sec:method} and \\cite[p.~3]{knuth1984} for $x^2$ details % sumary'), ['See', 'and', 'for', 'details'])
  assert.deepEqual(words('\\textbf{Bold words} stay, \\href{https://x.org}{link text} too'), ['Bold', 'words', 'stay', 'link', 'text', 'too'])
  assert.deepEqual(words('\\usepackage[margin=2.5cm]{geometry} \\begin{itemize} \\item Item one'), ['Item', 'one'])
  assert.deepEqual(words('Unclosed \\cref{sec: \\cref{sec:} trailing'), ['Unclosed'])
  assert.deepEqual(words("Don't split l’apostrophe, Zürich"), ["Don't", 'split', 'l’apostrophe', 'Zürich'])
  assert.deepEqual(words('An \\( inline \\) and \\[ display \\] end'), ['An', 'and', 'end'])
})

test('block exclusions cover display math and verbatim environments', () => {
  const text = 'Intro\n\\begin{equation}\n  mc squared\n\\end{equation}\nOutro\n\\[ a + b \\]\n\\begin{align*}\nx\n\\end{align*}'
  const blocks = blockExclusions(text)
  const covered = (word: string) => blocks.some(([a, b]) => text.indexOf(word) >= a && text.indexOf(word) < b)
  assert.ok(covered('mc squared'))
  assert.ok(covered('a + b'))
  assert.ok(covered('\nx\n'))
  assert.ok(!covered('Intro'))
  assert.ok(!covered('Outro'))
})

test('outline finds sections with levels, starred variants and markup in titles', () => {
  const text = '\\chapter{Intro}\n% \\section{Commented}\n\\section*{The \\textbf{Bold} part}\\label{s}\n\\subsection[Short]{Long title\n  over two lines}\n'
  assert.deepEqual(findOutline(text), [
    { level: 1, title: 'Intro', line: 1 },
    { level: 2, title: 'The Bold part', line: 3 },
    { level: 3, title: 'Long title over two lines', line: 4 }
  ])
  assert.equal(plainTitle('A~\\emph{nice} title\\label{x}'), 'A nice title')
})

test('labels and bibliography entries are extracted', () => {
  assert.deepEqual(findLabels('a\\label{eq:1}\n% \\label{gone}\n\\label{ fig:x }'), [
    { name: 'eq:1', line: 1 },
    { name: 'fig:x', line: 3 }
  ])
  const bib = '@comment{x}\n@Book{knuth1984,\n  author = {Donald E. Knuth},\n  title = {The {\\TeX}book},\n  year = 1984\n}\n@article{doe, title="Quoted", date={2020-01-02}}'
  assert.deepEqual(parseBibEntries(bib), [
    { key: 'knuth1984', type: 'book', title: 'The \\TeXbook', author: 'Donald E. Knuth', year: '1984' },
    { key: 'doe', type: 'article', title: 'Quoted', author: undefined, year: '2020' }
  ])
})

test('compile hints read magic comments, standalone documents and engine-only packages', () => {
  assert.deepEqual(compileHints('% !TEX program = xelatex\n\\documentclass{article}'), { engine: 'xelatex', standalone: true })
  assert.deepEqual(compileHints('% !TEX root = ../main.tex\n\\section{Intro}'), { root: '../main.tex', standalone: false })
  assert.deepEqual(compileHints('\\documentclass{article}\n\\usepackage[ngerman]{babel}\n\\usepackage{fontspec}'), { needsUnicodeEngine: true, standalone: true })
  assert.deepEqual(compileHints('% \\documentclass{article}\n% \\usepackage{fontspec}\nText'), { standalone: false })
  assert.deepEqual(compileHints('%!TeX TS-program = LuaLaTeX\n\\documentclass{article}\n\\usepackage{fontspec}'), { engine: 'lualatex', needsUnicodeEngine: true, standalone: true })
})

test('document language comes from babel or polyglossia', () => {
  assert.equal(documentLanguage('\\documentclass{article}\n\\usepackage[british]{babel}\n\\begin{document}'), 'en_GB')
  assert.equal(documentLanguage('\\usepackage[ngerman,provide=*]{babel}'), 'de')
  assert.equal(documentLanguage('\\usepackage[english,ngerman]{babel}'), 'de')
  assert.equal(documentLanguage('\\usepackage[ngerman,main=english]{babel}'), 'en')
  assert.equal(documentLanguage('\\usepackage{polyglossia}\n\\setdefaultlanguage[variant=british]{english}'), 'en')
  assert.equal(documentLanguage('% \\usepackage[french]{babel}\n\\documentclass{article}'), null)
})

test('spell scanning handles \\verb delimiters, commented \\end, and multi-line single-$ math', () => {
  assert.deepEqual(words('Run \\verb|foo_bar baz| and \\verb*+qux quux+ now'), ['Run', 'and', 'now'])
  assert.deepEqual(words('Use \\lstinline|code_word| or \\lstinline[lang=C]{int x} here'), ['Use', 'or', 'here'])

  const commentedEnd = 'Intro\n\\begin{equation}\n% \\end{equation}\nstill math\n\\end{equation}\nOutro'
  const blocks = blockExclusions(commentedEnd)
  const covered = (s: string, text: string, ex: [number, number][]) => ex.some(([a, b]) => text.indexOf(s) >= a && text.indexOf(s) < b)
  assert.ok(covered('still math', commentedEnd, blocks))
  assert.ok(!covered('Outro', commentedEnd, blocks))

  const multiMath = 'Before $alpha +\nbeta$ after\n\nUnclosed $foo\n\nNext paragraph prose'
  const multiBlocks = blockExclusions(multiMath)
  assert.ok(covered('beta', multiMath, multiBlocks))
  assert.ok(!covered('after', multiMath, multiBlocks))
  assert.ok(!covered('paragraph', multiMath, multiBlocks))

  assert.equal(countProseWords('\\begin{document}\nHello world $x + y$ \\verb|skipme|.\n\\end{document}'), 2)
})

test('spell scanning decodes LaTeX accent escapes into single Unicode words', () => {
  const line = 'Sylter Spezialit\\"aten f\\"{u}r M{\\"u}ller im Caf\\\'e an der Stra\\ss{}e'
  const tokens = proseWordTokens(line)
  assert.deepEqual(
    tokens.map((t) => t.word),
    ['Sylter', 'Spezialitäten', 'für', 'Müller', 'im', 'Café', 'an', 'der', 'Straße']
  )
  const sp = tokens.find((t) => t.word === 'Spezialitäten')!
  assert.equal(line.slice(sp.from, sp.to), 'Spezialit\\"aten')
})

test('parseBibEntries handles indented @ entries and escaped quotes', () => {
  const bib = [
    '  @article{indented1,',
    '    title = "A \\"Quoted\\" Study of {M{\\"u}ller}",',
    '    author = {Ada Lovelace},',
    '    year = {2024}',
    '  }',
    '  @inproceedings{indented2,',
    '    title = "Second Paper",',
    '    year = 2025',
    '  }'
  ].join('\n')
  assert.deepEqual(parseBibEntries(bib), [
    { key: 'indented1', type: 'article', title: 'A "Quoted" Study of M\\"uller', author: 'Ada Lovelace', year: '2024' },
    { key: 'indented2', type: 'inproceedings', title: 'Second Paper', author: undefined, year: '2025' }
  ])
})

test('compileHints recognizes subfiles and extractPreambleInfo collects macros and inputs', () => {
  assert.deepEqual(compileHints('\\documentclass[../main.tex]{subfiles}\n\\begin{document}\nHi\n\\end{document}'), {
    root: '../main.tex',
    standalone: false,
    subfile: true
  })
  const pre = extractPreambleInfo(
    [
      '\\documentclass{report}',
      '\\usepackage[ngerman]{babel}',
      '\\usepackage{fontspec}',
      '\\newcommand{\\R}{\\mathbb{R}}',
      '\\DeclareMathOperator*{\\argmin}{arg\\,min}',
      '\\graphicspath{{figures/}{plots/}}',
      '\\input{preamble/macros}',
      '\\begin{document}',
      '\\newcommand{\\ignored}{body}',
      '\\end{document}'
    ].join('\n')
  )
  assert.equal(pre.macros['\\R'], '\\mathbb{R}')
  assert.equal(pre.macros['\\argmin'], '\\operatorname*{arg\\,min}')
  assert.equal(pre.macros['\\ignored'], undefined)
  assert.deepEqual(pre.graphicsPaths, ['figures/', 'plots/'])
  assert.equal(pre.language, 'de')
  assert.equal(pre.needsUnicodeEngine, true)
  assert.deepEqual(pre.inputs, ['preamble/macros'])
})

test('findLatexFoldEndLine handles 2-line empty envs, same-line end+begin, nesting, and sections', () => {
  const foldAt = (doc: string, lineIdx: number) => {
    const lines = doc.split('\n')
    return findLatexFoldEndLine(lines.length, (i) => lines[i], lineIdx)
  }

  // 2-line empty env must not produce a zero-length fold.
  assert.equal(foldAt('\\begin{itemize}\n\\end{itemize}', 0), null)

  // Normal multi-line env folds its body lines (up to line before \end).
  assert.equal(foldAt('\\begin{itemize}\n  \\item one\n  \\item two\n\\end{itemize}', 0), 2)

  // Same-line \end{itemize} \begin{itemize} must start depth counting at \begin.
  assert.equal(foldAt('\\begin{itemize}\n  \\item a\n\\end{itemize} \\begin{itemize}\n  \\item b\n\\end{itemize}', 2), 3)

  // Nested same-name environments match the outer \end.
  assert.equal(foldAt('\\begin{itemize}\n  \\begin{itemize}\n    \\item inner\n  \\end{itemize}\n\\end{itemize}', 0), 3)

  // Sections fold until next equal/higher heading or \end{document}, excluding trailing blank lines.
  const secDoc = [
    '\\section{First}',
    'Body line 1',
    '\\subsection{Sub}',
    'Sub body',
    '',
    '\\section{Second}',
    'Second body',
    '',
    '\\end{document}'
  ].join('\n')
  assert.equal(foldAt(secDoc, 0), 3)
  assert.equal(foldAt(secDoc, 2), 3)
  assert.equal(foldAt(secDoc, 5), 6)
})
