import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cssLength, parseColumnSpec, parseVisual, type VNode } from '../src/shared/visualParse.ts'

const kinds = (nodes: VNode[]) => nodes.map((n) => n.kind)
const slice = (text: string, n: { from: number; to: number }) => text.slice(n.from, n.to)

test('preamble, title data and math macros', () => {
  const text = '\\documentclass{article}\n\\newcommand{\\R}{\\mathbb{R}}\n\\DeclareMathOperator{\\Tr}{tr}\n\\graphicspath{{figures/}{img/}}\n\\title{A \\emph{Study}}\n\\author{Ada}\n\\begin{document}\n\\maketitle\nHi\n\\end{document}\n'
  const doc = parseVisual(text)
  assert.equal(slice(text, doc.preamble!), text.slice(0, text.indexOf('\\begin{document}') + 16))
  assert.equal(doc.title, 'A \\emph{Study}')
  assert.equal(doc.author, 'Ada')
  assert.deepEqual(doc.macros, { '\\R': '\\mathbb{R}', '\\Tr': '\\operatorname{tr}' })
  assert.deepEqual(doc.graphicsPaths, ['figures/', 'img/'])
  assert.deepEqual(kinds(doc.nodes), ['maketitle', 'end'])
})

test('sections and nested formatting keep content ranges', () => {
  const text = '\\section*{The \\textbf{Bold} part}\\label{s:1}\nSome \\textbf{bold \\emph{and nested}} text.'
  const doc = parseVisual(text)
  assert.deepEqual(kinds(doc.nodes), ['section', 'format', 'label', 'format', 'format'])
  const [sec, , label, bold, emph] = doc.nodes as Extract<VNode, { contentFrom: number }>[]
  assert.equal(text.slice(sec.contentFrom, sec.contentTo), 'The \\textbf{Bold} part')
  assert.equal((label as unknown as { name: string }).name, 's:1')
  assert.equal(text.slice(bold.contentFrom, bold.contentTo), 'bold \\emph{and nested}')
  assert.equal(text.slice(emph.contentFrom, emph.contentTo), 'and nested')
})

test('inline and display math in all notations', () => {
  const text = 'a $x^2$ b \\(y\\) c \\[z\\] d $$w$$\n\\begin{equation}\\label{e}\n E=mc^2 % energy\n\\end{equation}\n\\begin{align*}a&=b\\\\c&=d\\end{align*}'
  const math = parseVisual(text).nodes.filter((n) => n.kind === 'math') as Extract<VNode, { kind: 'math' }>[]
  assert.deepEqual(
    math.map((m) => [m.display, m.tex]),
    [
      [false, 'x^2'],
      [false, 'y'],
      [true, 'z'],
      [true, 'w'],
      [true, 'E=mc^2'],
      [true, '\\begin{aligned}a&=b\\\\c&=d\\end{aligned}']
    ]
  )
})

test('escaped dollars and comments are not math', () => {
  const doc = parseVisual('costs \\$5 and \\$6 % $not math$\n')
  assert.deepEqual(kinds(doc.nodes), ['symbol', 'symbol', 'comment'])
})

test('letters: font groups, spacing commands and comments', () => {
  const body = '% ---- Sender ----\n{\\fontsize{16}{19}\\selectfont\\bfseries Alexander}\\par\\vspace{-4pt}\nStreet 8\\\\\n\\vspace{10pt}\n\\hfill Zurich, \\today\n\\newpage\n'
  const doc = parseVisual(`\\documentclass[11pt]{article}\n\\begin{document}\n${body}\\end{document}`)
  const nodes = doc.nodes.filter((n) => n.kind !== 'end')
  assert.deepEqual(kinds(nodes), ['comment', 'styled', 'layout', 'layout', 'layout', 'layout', 'layout', 'symbol', 'layout'])
  const styled = nodes[1] as Extract<VNode, { kind: 'styled' }>
  const text = `\\documentclass[11pt]{article}\n\\begin{document}\n${body}`
  assert.equal(text.slice(styled.contentFrom, styled.contentTo), 'Alexander')
  assert.deepEqual(styled.styles, ['bold'])
  assert.equal(styled.size?.toFixed(2), (16 / 11).toFixed(2))
  const hfill = nodes.find((n) => n.kind === 'layout' && text.slice(n.from, n.to) === '\\hfill') as Extract<VNode, { kind: 'layout' }>
  assert.equal(hfill.effect, 'right')
  assert.equal((nodes[nodes.length - 1] as Extract<VNode, { kind: 'layout' }>).effect, 'pagebreak')
})

test('plain brace groups are nodes without a style, escapes are symbols', () => {
  const doc = parseVisual('A {group} and 5\\,km \\textbar{} B')
  assert.deepEqual(doc.nodes.map((n) => (n.kind === 'symbol' ? n.text : n.kind)), ['styled', '\u2009', '|'])
})

test('lists number items per level', () => {
  const text = '\\begin{enumerate}\n\\item One\n\\item Two\n\\begin{itemize}\n\\item[*] Sub\n\\end{itemize}\n\\end{enumerate}'
  const items = parseVisual(text).nodes.filter((n) => n.kind === 'item') as Extract<VNode, { kind: 'item' }>[]
  assert.deepEqual(
    items.map((i) => [i.list, i.index, i.depth, i.level, i.label ?? null, text.slice(i.to, text.indexOf('\n', i.to))]),
    [
      ['enumerate', 1, 1, 1, null, 'One'],
      ['enumerate', 2, 1, 1, null, 'Two'],
      ['itemize', 1, 2, 1, '*', 'Sub']
    ]
  )
})

test('figures, graphics, captions and tables', () => {
  const text =
    '\\begin{figure}[ht]\n\\centering\n\\includegraphics[width=0.5\\linewidth]{plot}\n\\caption{A $y=x$ plot}\\label{fig:p}\n\\end{figure}\n' +
    '\\begin{tabular}{lr}\n\\toprule\nA & \\textbf{B} \\\\\n\\midrule\n\\multicolumn{2}{c}{Wide} \\\\[2pt]\n1 & 2\\\\\n\\bottomrule\n\\end{tabular}'
  const doc = parseVisual(text)
  const float = doc.nodes.find((n) => n.kind === 'float')!
  assert.equal(slice(text, float), text.slice(0, text.indexOf('\\end{figure}') + 12))
  const g = doc.nodes.find((n) => n.kind === 'graphic') as Extract<VNode, { kind: 'graphic' }>
  assert.deepEqual([g.path, g.options], ['plot', 'width=0.5\\linewidth'])
  const table = doc.nodes.find((n) => n.kind === 'table') as Extract<VNode, { kind: 'table' }>
  assert.deepEqual(
    table.rows.map((r) => [r.ruleAbove, r.cells.map((c) => `${c.tex}/${c.span}${c.align ? '/' + c.align : ''}`)]),
    [
      [true, ['A/1', '\\textbf{B}/1']],
      [true, ['Wide/2/center']],
      [false, ['1/1', '2/1']],
      [true, []]
    ]
  )
})

test('references, citations, links and typographic symbols', () => {
  const text = 'See \\cref{a,b} and \\cite[p.~2]{knuth} at \\href{https://x.org}{the site} -- or --- ``quoted\'\' \\LaTeX{} 50\\%'
  const doc = parseVisual(text)
  const pick = (k: string) => doc.nodes.filter((n) => n.kind === k)
  assert.deepEqual((pick('ref')[0] as { keys: string[] }).keys, ['a', 'b'])
  assert.deepEqual((pick('cite')[0] as { keys: string[] }).keys, ['knuth'])
  const link = pick('link')[0] as Extract<VNode, { kind: 'link' }>
  assert.deepEqual([link.url, text.slice(link.contentFrom, link.contentTo)], ['https://x.org', 'the site'])
  assert.deepEqual(
    (pick('symbol') as { text: string }[]).map((s) => s.text),
    ['–', '—', '“', '”', 'LaTeX', '%']
  )
})

test('verbatim content is skipped', () => {
  const doc = parseVisual('\\begin{verbatim}\n\\textbf{x} $y$\n\\end{verbatim}\nafter $z$')
  assert.deepEqual(kinds(doc.nodes), ['math'])
})

test('LaTeX accent escapes render as Unicode symbol nodes', () => {
  const text = 'Spezialit\\"aten, \\"{o}konomisch, caf\\\'e, fran\\c{c}ais, {\\"u}ber, gro\\"s'
  const symbols = parseVisual(text).nodes.filter((n) => n.kind === 'symbol') as Extract<VNode, { kind: 'symbol' }>[]
  assert.deepEqual(
    symbols.map((s) => s.text),
    ['ä', 'ö', 'é', 'ç', 'ü', 'ß']
  )
})

test('tabular column alignments, borderless vs ruled detection, \\rule, \\input and \\centering', () => {
  assert.deepEqual(parseColumnSpec('@{ }l c *{2}{r} p{4cm}'), ['left', 'center', 'right', 'right', 'left'])

  const doc = parseVisual(
    [
      '\\begin{titlepage}',
      '\\centering',
      '\\rule{0.8\\linewidth}{0.5pt}',
      '\\begin{tabular}{rl}',
      'Student: & Alexander \\\\',
      'ID: & 12345 \\\\',
      '\\end{tabular}',
      '\\end{titlepage}',
      '\\input{sections/01_intro}',
      '\\include{chapters/methods}'
    ].join('\n')
  )

  const centering = doc.nodes.find((n) => n.kind === 'layout' && n.effect === 'align-center')
  assert.ok(centering)
  const rule = doc.nodes.find((n) => n.kind === 'rule') as Extract<VNode, { kind: 'rule' }>
  assert.equal(rule.width, '0.8\\linewidth')
  const table = doc.nodes.find((n) => n.kind === 'table') as Extract<VNode, { kind: 'table' }>
  assert.deepEqual(table.colAligns, ['right', 'left'])
  assert.equal(table.hasRules, false)
  const includes = doc.nodes.filter((n) => n.kind === 'include') as Extract<VNode, { kind: 'include' }>[]
  assert.deepEqual(
    includes.map((i) => [i.command, i.target]),
    [
      ['input', 'sections/01_intro'],
      ['include', 'chapters/methods']
    ]
  )
})

type NodeOf<K, N = VNode> = N extends { kind: infer Kinds } ? (K extends Kinds ? N : never) : never
const only = <K extends VNode['kind']>(text: string, kind: K) => parseVisual(text).nodes.filter((n) => n.kind === kind) as NodeOf<K>[]

test('options and lengths of environments are part of their marker', () => {
  const begin = (source: string) => {
    const [b] = only(`${source}\nText`, 'begin')
    return [source.slice(b.to), b.title]
  }
  assert.deepEqual(begin('\\begin{itemize}[leftmargin=*, itemsep=2pt]'), ['', undefined])
  assert.deepEqual(begin('\\begin{minipage}[t]{0.48\\textwidth}'), ['', undefined])
  assert.deepEqual(begin('\\begin{minipage}[t][5cm][c]{0.48\\textwidth}'), ['', undefined])
  assert.deepEqual(begin('\\begin{multicols}{2}'), ['', undefined])
  assert.deepEqual(begin('\\begin{wrapfigure}[8]{r}{4cm}'), ['', undefined])
  assert.deepEqual(begin('\\begin{theorem}[Pythagoras]'), ['', 'Pythagoras'])
  assert.deepEqual(begin('\\begin{frame}[fragile]{A title}'), ['', 'A title'])
  assert.deepEqual(begin('\\begin{unknown}{x}'), ['{x}', undefined])
})

test('lists take their bullets from their options', () => {
  const markers = (options: string, kind = 'enumerate') => only(`\\begin{${kind}}[${options}]\n\\item a\n\\item b\n\\end{${kind}}`, 'item').map((i) => i.marker)
  assert.deepEqual(markers('label=(\\alph*)'), ['(a)', '(b)'])
  assert.deepEqual(markers('noitemsep, label={\\Roman*.}, leftmargin=*'), ['I.', 'II.'])
  assert.deepEqual(markers('(i)'), ['(i)', '(ii)'])
  assert.deepEqual(markers('label=--', 'itemize'), ['--', '--'])
  assert.deepEqual(markers('noitemsep'), [undefined, undefined])
})

test('tables read their width and position in any order, and nest', () => {
  const [star] = only('\\begin{tabular*}{0.97\\textwidth}[t]{l@{\\extracolsep{\\fill}}r}\nA & B \\\\\n\\end{tabular*}', 'table')
  assert.deepEqual([star.width, star.colAligns, star.rows.map((r) => r.cells.map((c) => c.tex))], ['0.97\\textwidth', ['left', 'right'], [['A', 'B']]])
  const text = '\\begin{tabular}{ll}\nA & \\begin{tabular}{l}x\\\\y & z\\end{tabular} \\\\\nB & C \\\\\n\\end{tabular} after'
  const [outer, ...rest] = only(text, 'table')
  assert.equal(rest.length, 0)
  assert.equal(text.slice(outer.to), ' after')
  assert.deepEqual(outer.rows.map((r) => r.cells.map((c) => c.tex)), [['A', '\\begin{tabular}{l}x\\\\y & z\\end{tabular}'], ['B', 'C']])
})

test('code and web addresses are taken literally', () => {
  const text = 'Use \\verb|$HOME| and \\verb+a--b+ then $x$ costs \\verb|50%| and \\lstinline[language=C]{int %d;} end'
  const doc = parseVisual(text)
  assert.deepEqual(kinds(doc.nodes), ['verb', 'verb', 'math', 'verb', 'verb'])
  assert.deepEqual(only(text, 'verb').map((v) => text.slice(v.contentFrom, v.contentTo)), ['$HOME', 'a--b', '50%', 'int %d;'])
  assert.deepEqual(only('\\url{https://a.b/x%20y} more \\href{https://c.d/50\\%#e}{label} -- x', 'link').map((l) => l.url), ['https://a.b/x%20y', 'https://c.d/50%#e'])
  assert.deepEqual(kinds(parseVisual('\\begin{tikzpicture}\n\\draw (0,0) -- (1,1); $x$\n\\end{tikzpicture}').nodes), ['drawing'])
})

test('breaks, spaces and fills inside a line', () => {
  const effects = (text: string) => only(text, 'layout').map((l) => l.effect)
  assert.deepEqual(effects('Street 1 \\\\ 8000 Zurich \\\\\nNext'), ['break', undefined])
  assert.deepEqual(effects('A \\hfill 2020 \\\\'), ['fill', undefined])
  assert.deepEqual(effects('\\hfill 2020'), ['right'])
  assert.deepEqual(effects('A \\hfill\nB'), [undefined])
  assert.deepEqual(effects('A\\hspace{1cm}B'), ['space'])
  assert.deepEqual(effects('A\\hspace*{\\fill}B'), ['fill'])
  assert.deepEqual(effects('A\\hspace{-1cm}B'), [undefined])
  assert.deepEqual(effects('One\\par Two'), ['break'])
})

test('lengths become CSS', () => {
  assert.deepEqual(['0.5\\linewidth', '\\textwidth', '2em', '0pt', '-3pt', '\\foo', '1cm'].map(cssLength), ['50%', '100%', '2em', 0, 0, null, '2.83em'])
})
