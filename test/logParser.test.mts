import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { explainLogEntry } from '../src/shared/logHints.ts'
import { findUnclosed, locateLogEntries } from '../src/shared/logLocate.ts'
import { latexmkEntries, parseLatexLog, toProjectPath, type ParsedLogEntry } from '../src/shared/logParser.ts'

const opts = { root: '/Users/me/paper', mainDir: '' }

test('parses errors, warnings and bad boxes from a real pdflatex log', () => {
  const log = readFileSync(new URL('./fixtures/sample.log', import.meta.url), 'utf8')
  const entries = parseLatexLog(log, opts)
  const simple = entries.map(({ level, file, line, message }) => ({ level, file, line, message }))

  assert.deepEqual(
    simple.filter((e) => e.level === 'error'),
    [
      { level: 'error', file: 'chapters/one.tex', line: 2, message: 'Undefined control sequence.' },
      { level: 'error', file: 'main.tex', line: 16, message: 'Undefined control sequence.' }
    ]
  )
  assert.ok(simple.some((e) => e.level === 'warning' && e.file === 'main.tex' && e.line === 10 && /sec:missing/.test(e.message)))
  assert.ok(simple.some((e) => e.level === 'warning' && /There were undefined references/.test(e.message)))
  assert.ok(simple.some((e) => e.level === 'typesetting' && e.file === 'main.tex' && e.line === 15))
  assert.match(entries.find((e) => e.file === 'chapters/one.tex')!.context ?? '', /\\badcommand/)
})

test('attributes package warnings with continuation lines', () => {
  const log = [
    '(./main.tex',
    'Package hyperref Warning: Token not allowed in a PDF string (Unicode):',
    '(hyperref)                removing `\\textbf\' on input line 17.',
    '',
    ')'
  ].join('\n')
  const [w] = parseLatexLog(log, opts)
  assert.equal(w.level, 'warning')
  assert.equal(w.file, 'main.tex')
  assert.equal(w.line, 17)
  assert.match(w.message, /removing `\\textbf'/)
})

test('handles errors without -file-line-error', () => {
  const log = ['(./sub/doc.tex', '! Missing $ inserted.', '<inserted text>', '                $', 'l.42 x^', '       2', ')'].join('\n')
  const [e] = parseLatexLog(log, opts)
  assert.deepEqual([e.level, e.file, e.line, e.message], ['error', 'sub/doc.tex', 42, 'Missing $ inserted.'])
})

test('maps paths relative to the main file directory and rejects outside paths', () => {
  const o = { root: '/Users/me/paper', mainDir: 'src' }
  assert.equal(toProjectPath('./intro.tex', o), 'src/intro.tex')
  assert.equal(toProjectPath('../figures/a.tex', o), 'figures/a.tex')
  assert.equal(toProjectPath('/usr/local/texlive/2026/texmf-dist/tex/latex/base/article.cls', o), undefined)
  assert.equal(toProjectPath('/Users/me/paper/.underleaf/build/main.aux', o), undefined)
})

test('picks bibliography problems out of latexmk output, ignoring its summaries', () => {
  const out = [
    'Latexmk: Errors, in force_mode: so I tried finishing targets',
    'Latexmk: Summary of warnings from last run of *latex:',
    "Warning--empty journal in knuth",
    "I couldn't open database file refs.bib",
    'WARN - Duplicate entry key x',
    'INFO - This is Biber 2.20',
    "Latexmk: Missing input file 'refs.bib'"
  ].join('\n')
  assert.deepEqual(
    latexmkEntries(out).map((e) => [e.level, e.message]),
    [
      ['warning', 'BibTeX: empty journal in knuth'],
      ['error', "BibTeX: I couldn't open database file refs.bib"],
      ['warning', 'Biber: Duplicate entry key x'],
      ['error', "Missing input file 'refs.bib'"]
    ]
  )
})

test('parses quoted paths with spaces, LuaTeX/XeTeX/xdvipdfmx warnings, and unbalanced parens', () => {
  const log = [
    '("chapters/Chapter 1.tex"',
    'LuaTeX Warning: Font feature not found on input line 9.',
    'XeTeX Warning: Missing glyph in font on input line 14.',
    'xdvipdfmx:warning: Couldn\'t open font map file',
    '"chapters/Chapter 1.tex":22: Undefined control sequence.',
    'l.22 \\badcmd',
    'extra closing parens )))))))',
    ')',
    '(./main.tex',
    'xdvipdfmx:fatal: Invalid font',
    ')'
  ].join('\n')
  const entries = parseLatexLog(log, opts)
  assert.ok(entries.some((e) => e.level === 'warning' && e.file === 'chapters/Chapter 1.tex' && e.line === 9 && /Font feature/.test(e.message)))
  assert.ok(entries.some((e) => e.level === 'warning' && e.file === 'chapters/Chapter 1.tex' && e.line === 14 && /Missing glyph/.test(e.message)))
  assert.ok(entries.some((e) => e.level === 'warning' && e.file === 'chapters/Chapter 1.tex' && /xdvipdfmx/.test(e.message)))
  assert.ok(entries.some((e) => e.level === 'error' && e.file === 'chapters/Chapter 1.tex' && e.line === 22 && /Undefined control sequence/.test(e.message)))
  assert.ok(entries.some((e) => e.level === 'error' && e.file === 'main.tex' && /Invalid font/.test(e.message)))
})

test('extracts .bib file and line from BibTeX and Biber errors', () => {
  const out = [
    'Repeated entry---line 42 of file refs.bib',
    'ERROR - BibTeX subsystem: /tmp/biber_tmp_123/refs.bib_9981.utf8, line 17, syntax error: found "foo"',
    "WARN - Invalid date in 'bib/sources.bib' on line 88"
  ].join('\n')
  const entries = latexmkEntries(out, opts)
  assert.deepEqual(
    entries.map((e) => ({ level: e.level, file: e.file, line: e.line })),
    [
      { level: 'error', file: 'refs.bib', line: 42 },
      { level: 'error', file: 'refs.bib', line: 17 },
      { level: 'warning', file: 'bib/sources.bib', line: 88 }
    ]
  )
})

// ---- Logs of real broken documents (TeX Live 2026) ----

const fixture = (name: string) => parseLatexLog(readFileSync(new URL(`./fixtures/logs/${name}.log`, import.meta.url), 'utf8'), opts)
const brief = (entries: { level: string; file?: string; line?: number; message: string }[]) => entries.map((e) => [e.level, e.file, e.line, e.message])
const project = (files: Record<string, string>) => ({
  files: Object.keys(files),
  readFile: async (f: string) => files[f] ?? Promise.reject(new Error('missing')),
  md5: (text: string) => createHash('md5').update(text).digest('hex')
})

test('an unclosed brace is one error at the place where it was opened', async () => {
  const main = '\\documentclass{article}\n\n\\begin{document}\nText \\textbf{bold here\n\nNext para.\n\nmore\n\\end{document}\n'
  const parsed = fixture('unclosed-brace')
  assert.deepEqual(brief(parsed), [['error', undefined, undefined, 'File ended while scanning use of \\textbf .']])
  assert.match(parsed[0].hint!, /never closed/)
  const [e, ...rest] = await locateLogEntries(parsed, project({ 'main.tex': main }))
  assert.equal(rest.length, 0)
  assert.deepEqual([e.file, e.line], ['main.tex', 4])
  assert.match(e.hint!, /Add the missing \}/)
  assert.ok(!('search' in e))
})

test('an unclosed brace in a chapter is not blamed on the main file, nor on an unused copy', async () => {
  const chapter = 'Vor \\emph{ok} dem.\n\nWir sagen \\textbf{Über   die Größe % kommentar\nder \\emph{Dinge} und\n\nmehr.\n'
  const parsed = fixture('unclosed-brace-in-chapter')
  assert.deepEqual([parsed.length, parsed[0].file, parsed[0].line], [1, 'main.tex', 4])
  const files = { 'backup/ä b.tex': chapter, 'ch/ä b.tex': chapter, 'main.tex': '\\input{ch/ä b}' }
  const [e] = await locateLogEntries(parsed, project(files))
  assert.deepEqual([e.file, e.line], ['ch/ä b.tex', 3])
  // Without a match the place from the log stays.
  const [kept] = await locateLogEntries(parsed, project({ 'main.tex': 'nothing here' }))
  assert.deepEqual([kept.file, kept.line], ['main.tex', 4])
})

test('finds the brace that is really open', () => {
  const line = (src: string, runaway: string, command?: string) => src.slice(0, findUnclosed(src, runaway, command)).split('\n').length
  assert.equal(line('\\label{Intro}\n% \\section{Intro\n\\section{Intro\n\ntext', '{Intro \\par text'), 3)
  assert.equal(line('\\emph{a b}\n\\emph{a b\n', '{a b \\par', '\\emph'), 2)
  assert.equal(line('x\n\\parbox[t\n\ny', '[t \\par y'), 2)
  assert.equal(findUnclosed('\\textbf{fine}', '{fine'), -1)
  assert.equal(findUnclosed('\\textbf{50\\% of \\{', '{50\\% of \\{'), 7)
})

test('a verbatim without an end and a document without an end say so', async () => {
  const [v, ...more] = await locateLogEntries(fixture('unclosed-verbatim'), project({ 'main.tex': 'a\n\\begin{verbatim}\nfoo\n' }))
  assert.equal(more.length, 0)
  assert.deepEqual([v.file, v.line], ['main.tex', 2])
  assert.match(v.hint!, /\\end\{verbatim\}/)
  const end = fixture('no-end-document')
  assert.deepEqual(brief(end), [['error', 'main.tex', undefined, 'Emergency stop: no legal \\end found.']])
  assert.match(end[0].hint!, /\\end\{document\}/)
})

test('names with spaces and parentheses keep their warnings', () => {
  assert.deepEqual(brief(fixture('names-with-spaces')), [
    ['warning', 'Arbeit (final).tex', 4, "Reference `no' on page 1 undefined."],
    ['error', 'chapters/kapitel eins.tex', 3, 'Undefined control sequence.'],
    ['warning', 'chapters/kapitel eins.tex', 3, "Reference `nada' on page 1 undefined."],
    ['warning', 'Arbeit (final).tex', undefined, 'There were undefined references.']
  ])
})

test('names without an extension or with a closing parenthesis do not swallow the next file', () => {
  const log = '(/usr/share/foo.xyz) (see page 3) (./one two.tex (./b.tex) text (in parentheses)\nLaTeX Warning: Something on input line 5.\n)'
  assert.deepEqual(brief(parseLatexLog(log, opts)), [['warning', 'one two.tex', 5, 'Something.']])
})

test('missing packages and images are one entry each, with a line', () => {
  assert.deepEqual(brief(fixture('missing-package')), [['error', 'main.tex', 3, "LaTeX Error: File `nonexistentpkg.sty' not found."]])
  assert.deepEqual(brief(fixture('missing-image')), [
    ['error', 'main.tex', 4, "Package pdftex.def Error: File `figures/none.png' not found: using draft setting."]
  ])
})

test('a missing package is marked where it is loaded, not where TeX stopped', async () => {
  const text = '% \\usepackage{nonexistentpkg}\n\\usepackage[a]{\n  graphicx,\n  nonexistentpkg\n}\n'
  const [entry] = await locateLogEntries(fixture('missing-package'), { files: ['main.tex'], readFile: async () => text })
  assert.deepEqual([entry.file, entry.line], ['main.tex', 4])
})

test('a missing font is named and its follow-up errors are left out', () => {
  const entries = fixture('missing-font')
  assert.equal(entries.length, 1)
  assert.match(entries[0].message, /^Package fontspec Error: The font "Nope Font XYZ" cannot be found/)
  assert.match(entries[0].hint!, /"Nope Font XYZ" is not installed/)
})

test('characters the font does not contain are one warning per font', async () => {
  const entries = fixture('missing-characters').filter((e) => e.level === 'warning')
  assert.deepEqual(entries.map((e) => e.message), ['Missing character: There is no 😀 м и р in font lmroman10-regular.'])
  const [e] = await locateLogEntries(entries, project({ 'main.tex': 'a\nb\nHello 😀 → мир' }))
  assert.deepEqual([e.file, e.line], ['main.tex', 3])
  const quiet = 'Missing character: There is no 1 ("31) in font nullfont!\nMissing character: There is no \ufe0f (U+FE0F) in font x!'
  assert.deepEqual(parseLatexLog(quiet, opts), [])
})

test('a first build with a table of contents has no errors', () => {
  const out = [
    'No file main.toc.',
    "Latexmk: Missing input file 'main.toc' message in .log file:",
    '  No file main.toc.',
    "Latexmk: Missing input file 'main.lof' message in .log file:"
  ].join('\n')
  assert.deepEqual(latexmkEntries(out, opts), [])
})

test('a .bib file that does not exist is an error at the line that names it', async () => {
  const out = [
    'Reason: I am configured only to use bibtex/biber if all .bib files exist,',
    "but the following didn't:",
    '  nope.bib',
    'Latexmk: All targets (main.pdf) are up-to-date'
  ].join('\n')
  const files = { 'main.tex': '% \\bibliography{nope}\n\\addbibresource{bib/nope.bib}\n' }
  const [e, ...rest] = await locateLogEntries(latexmkEntries(out, opts), project(files))
  assert.equal(rest.length, 0)
  assert.deepEqual([e.level, e.file, e.line, e.message], ['error', 'main.tex', 2, "Bibliography file 'nope.bib' was not found."])
})

test('Biber errors in its hashed copy are traced back to the .bib file', async () => {
  const out = 'ERROR - BibTeX subsystem: /var/T/biber_tmp_z9cg/34291393d4a0359cbc302d0d1c392c16_26047.utf8, line 4, syntax error: found "year", expected end of entry'
  const entries = latexmkEntries(out, opts)
  assert.deepEqual(brief(entries), [['error', undefined, 4, 'Biber: syntax error: found "year", expected end of entry']])
  const text = '\n\n\n year={2000}\n'
  // The hash is the MD5 of "b.bib".
  const p = project({ 'a.bib': text, 'refs/b.bib': text })
  assert.equal((await locateLogEntries(entries, p))[0].file, 'refs/b.bib')
  // Without hashing, two files that both fit are left open and a single one is used.
  assert.equal((await locateLogEntries(entries, { ...p, md5: undefined }))[0].file, undefined)
  assert.equal((await locateLogEntries(entries, { ...p, md5: undefined, files: ['a.bib'] }))[0].file, 'a.bib')
})

test('two unknown commands on one line stay two errors; exact repeats become one', () => {
  const block = (cmd: string) => `./main.tex:4: Undefined control sequence.\nl.4 Hello ${cmd}\n          x\n`
  const entries = parseLatexLog(['(./main.tex', block('\\foo'), block('\\bar'), block('\\foo')].join('\n'), opts)
  assert.deepEqual(entries.map((e) => /\\foo|\\bar/.exec(e.hint!)?.[0]), ['\\foo', '\\bar'])
})

test('explains common errors in plain words', () => {
  const hint = (message: string, context?: string, level: ParsedLogEntry['level'] = 'error') => explainLogEntry({ level, message, context }) ?? ''
  assert.match(hint('Undefined control sequence.', 'l.4 \\includegraphics\n   {x}'), /\\usepackage\{graphicx\}/)
  assert.match(hint('Undefined control sequence.', 'l.4 \\foo'), /does not know the command \\foo/)
  assert.match(hint('LaTeX Error: Environment align* undefined.'), /\\usepackage\{amsmath\}/)
  assert.match(hint('LaTeX Error: \\begin{itemize} on input line 4 ended by \\end{document}.'), /on line 4 .*\\end\{itemize\}/)
  assert.match(hint('LaTeX Error: \\begin{document} ended by \\end{foo}.'), /without a matching \\begin\{foo\}/)
  assert.match(hint('Missing $ inserted.'), /formula/)
  assert.match(hint("Too many }'s."), /without a matching \{/)
  assert.match(hint('Extra alignment tab has been changed to \\cr.'), /more columns/)
  assert.match(hint("You can't use `macro parameter character #' in math mode."), /\\#/)
  assert.match(hint('LaTeX Error: Unicode character ≤ (U+2264) not set up for use with LaTeX.'), /character ≤/)
  assert.match(hint('LaTeX Error: Command \\foo already defined.'), /\\renewcommand/)
  assert.match(hint("Citation `x' on page 1 undefined.", undefined, 'warning'), /"x"/)
  assert.equal(hint('Something nobody has heard of.'), '')
})
