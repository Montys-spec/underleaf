import { test } from 'node:test'
import assert from 'node:assert/strict'
import { history, undo } from '@codemirror/commands'
import type { EditorState, TransactionSpec } from '@codemirror/state'
import { load, show, stateOf, viewOf } from './helpers/renderer.mts'

const { formatSpec, headingSpec, headingsFor, listSpec, mathSpec, linkSpec, figureSpec, tableSpec, currentHeading, continueList, toggleCommand } = await load('editor/commands.ts')
const { visualEditor, visualKeymap } = await load('editor/visual/visual.ts')
const visual = visualEditor({ load: async () => null })

type Case = [before: string, after: string | null]

/** Runs a command on each document; null means it leaves the document alone. */
function check(command: (state: EditorState) => TransactionSpec | null, cases: Case[]): void {
  for (const [before, after] of cases) {
    const state = stateOf(before)
    const spec = command(state)
    assert.equal(spec ? show(state.update(spec).state) : null, after, before)
  }
}

const list = (body: string, kind = 'itemize', options = '') => `\\begin{${kind}}${options}\n${body}\n\\end{${kind}}`

test('bold wraps words, selections and paragraphs', () => {
  check((s) => formatSpec(s, 'textbf'), [
    ['some wo¦rd here', 'some \\textbf{wo¦rd} here'],
    ['some ¦ here', 'some \\textbf{¦} here'],
    ['Z\\"u¦rich', '\\textbf{Z\\"u¦rich}'],
    ['a ¦word¦ b', 'a \\textbf{¦word¦} b'],
    ['a¦ word ¦b', 'a \\textbf{¦word¦} b'],
    ['¦One\n\nTwo¦', '\\textbf{¦One}\n\n\\textbf{Two¦}'],
    [list('\\item ¦One\n\\item Two¦'), list('\\item \\textbf{¦One}\n\\item \\textbf{Two¦}')],
    ['¦\\section{One}\nTwo¦', '\\section{\\textbf{¦One}}\n\\textbf{Two¦}'],
    ['¦One % note\nTwo¦', '\\textbf{¦One} % note\n\\textbf{Two¦}'],
    ['\\begin{tabular}{ll}\nA¦1 & B2 \\\\\n\\hline\nC & D¦ \\\\\n\\end{tabular}', '\\begin{tabular}{ll}\nA\\textbf{¦1} & \\textbf{B2} \\\\\n\\hline\n\\textbf{C} & \\textbf{D¦} \\\\\n\\end{tabular}'],
    ['¦One \\\\¦\nTwo', '\\textbf{¦One¦} \\\\\nTwo'],
    ['See \\ref{a¦b}', null],
    ['\\text¦it{x}', null]
  ])
})

test('bold keeps other commands whole', () => {
  check((s) => formatSpec(s, 'textbf'), [
    ['aa ¦bb \\emph{cc¦ dd}', 'aa \\textbf{¦bb} \\emph{\\textbf{cc¦} dd}'],
    ['aa ¦bb \\textbf{cc¦ dd}', 'aa \\textbf{¦bb cc dd¦}'],
    ['aa ¦bb \\fbox{cc¦ dd}', 'aa \\textbf{¦bb \\fbox{cc dd}¦}'],
    ['aa ¦bb \\textcolor{red}{cc¦ dd}', 'aa \\textbf{¦bb} \\textcolor{red}{\\textbf{cc¦} dd}'],
    ['¦a \\small b¦', '\\textbf{¦a} \\small \\textbf{b¦}'],
    ['¦a \\emph{b} c¦', '\\textbf{¦a \\emph{b} c¦}'],
    ['¦a \\textbf{b} c¦', '\\textbf{¦a b c¦}'],
    ['a ¦b $x¦+y$ c', 'a \\textbf{¦b $x+y$¦} c'],
    ['¦R\\¦&D', '\\textbf{¦R\\&¦}D']
  ])
})

test('bold is undone where it applies', () => {
  check((s) => formatSpec(s, 'textbf'), [
    ['\\textbf{a \\emph{b} c¦ d}', 'a \\emph{b} c¦ d'],
    ['x ¦\\textbf{one}¦', 'x ¦one¦'],
    ['x \\textbf{¦one¦}', 'x ¦one¦'],
    ['x \\textbf{one ¦two¦ three}', 'x \\textbf{one} ¦two¦ \\textbf{three}'],
    ['x \\textbf{¦one¦ two}', 'x ¦one¦ \\textbf{two}'],
    ['x \\textbf{a \\emph{b ¦c¦} d}', 'x a \\emph{b ¦c¦} d'],
    ['¦\\textbf{One}\n\n\\textbf{Two}¦', '¦One\n\nTwo¦'],
    // At the end of bold text the command stops the bold.
    ['\\textbf{one¦} two', '\\textbf{one}¦ two'],
    ['\\textbf{¦} two', '¦ two']
  ])
  check((s) => formatSpec(s, 'textit'), [
    ['an \\emph{o¦ne}', 'an o¦ne'],
    ['\\textbf{one ¦two¦}', '\\textbf{one \\textit{¦two¦}}']
  ])
})

test('formatting twice gives the text back', () => {
  for (const doc of ['a ¦b c¦ d', '¦One\n\nTwo¦', list('\\item ¦One\n\\item Two¦'), 'wo¦rd', '¦a \\emph{b} c¦', '¦One % note\nTwo¦']) {
    const once = stateOf(doc).update(formatSpec(stateOf(doc), 'textbf')).state
    assert.equal(show(once.update(formatSpec(once, 'textbf')).state), doc)
  }
})

test('headings keep labels, short titles and stars', () => {
  check((s) => headingSpec(s, ''), [
    ['\\section{In¦tro}\\label{sec:intro}', 'Intro¦\\label{sec:intro}'],
    ['\\section{¦}', '¦'],
    ['\\section*[Short]{Lo¦ng} % x}', 'Long¦ % x}'],
    ['pl¦ain', null]
  ])
  check((s) => headingSpec(s, 'subsection'), [
    ['\\section{In¦tro}\\label{sec:intro}', '\\subsection{Intro¦}\\label{sec:intro}'],
    ['\\section[Short]{Lo¦ng}', '\\subsection[Short]{Long¦}'],
    ['\\section*{Lo¦ng}', '\\subsection*{Long¦}'],
    ['\\section{A \\textbf{b} c¦}', '\\subsection{A \\textbf{b} c¦}'],
    ['Te¦xt', '\\subsection{Text¦}'],
    ['Te¦xt \\\\', '\\subsection{Text¦}'],
    ['Te¦xt % note', '\\subsection{Text¦} % note'],
    ['¦', '\\subsection{¦Title¦}'],
    ['  ¦', '  \\subsection{¦Title¦}'],
    ['¦One\nTwo¦', '\\subsection{One}\n\\subsection{Two¦}'],
    ['¦One\n¦Two', '\\subsection{One¦}\nTwo'],
    ['\\textbf{O¦ne\nTwo}', null],
    ['\\begin{cen¦ter}', null]
  ])
})

test('a list item that becomes a heading leaves the list', () => {
  check((s) => headingSpec(s, 'section'), [
    [list('\\item Fo¦o'), '\\section{Fo¦o}'],
    [list('  \\item One\n  \\item Tw¦o\n  \\item Three'), `${list('  \\item One')}\n\\section{Tw¦o}\n${list('  \\item Three')}`],
    [list(`\\item One\n${list('\\item Tw¦o')}`), null]
  ])
})

test('the heading menu offers what the class defines', () => {
  const names = (cls: string) => headingsFor(stateOf(`¦\\documentclass[11pt]{${cls}}`)).map((h: { value: string }) => h.value)
  assert.deepEqual(names('letter'), [''])
  assert.ok(!names('article').includes('chapter'))
  assert.ok(names('report').includes('chapter'))
  assert.equal(headingsFor(stateOf('¦A chapter file')).length, 6)
  assert.equal(currentHeading({ state: stateOf('\\subsection[S]{A¦}\\label{x}') }), 'subsection')
})

test('lists are made, changed and undone', () => {
  check((s) => listSpec(s, 'enumerate'), [
    ['¦', list('  \\item ¦', 'enumerate')],
    ['¦One\nTwo¦', list('  \\item One\n  \\item Two¦', 'enumerate')],
    ['¦Street 1 \\\\\nCity¦', list('  \\item Street 1\n  \\item City¦', 'enumerate')],
    ['¦One\nline\n\nTwo¦', list('  \\item One\nline\n  \\item Two¦', 'enumerate')],
    [list('  ¦\\item One\n  \\item Two¦'), list('  ¦\\item One\n  \\item Two¦', 'enumerate')],
    [`¦${list('  \\item One\n  \\item Two')}¦`, `¦${list('  \\item One\n  \\item Two', 'enumerate')}¦`],
    [list('\\item O¦ne', 'itemize', '[leftmargin=*]'), list('\\item O¦ne', 'enumerate', '[leftmargin=*]')],
    [list('\\item O¦ne', 'itemize', '[label={--}]'), list('\\item O¦ne', 'enumerate')],
    [list('\\item O¦ne', 'enumerate'), 'O¦ne'],
    [list('  \\item O¦ne\n  \\item Two', 'enumerate'), 'O¦ne\n\nTwo'],
    [list(`  \\item One\n  ${list('\\item Tw¦o', 'enumerate')}`), list('  \\item One\n\\item Tw¦o')],
    ['¦Text\n\\begin{center}\nx\n\\end{center}¦', `Text\n\\begin{center}\nx\n\\end{center}\n${list('  \\item ¦', 'enumerate')}`]
  ])
})

const PRE = '\\documentclass{article}\n\\begin{document}\n'

test('insertions land in the body and bring their package', () => {
  const hyper = '\\documentclass{article}\n\\usepackage{hyperref}\n\\begin{document}\n'
  check((s) => linkSpec(s), [
    [`${PRE}see ¦here¦`, `${hyper}see \\href{https://¦}{here}`],
    [`${hyper}see ¦`, `${hyper}see \\href{https://¦}{link text}`],
    [`¦${PRE}x`, `${hyper}\\href{https://¦}{link text}x`],
    ['¦One\n\nTwo¦', 'One\n\nTwo\\href{https://¦}{link text}'],
    ['\\documentclass{moderncv}\n\\begin{document}\n¦', '\\documentclass{moderncv}\n\\begin{document}\n\\href{https://¦}{link text}']
  ])
  check((s) => mathSpec(s, false), [
    ['a ¦x¦ b', 'a $x¦$ b'],
    ['a $x¦$ b', null],
    ['¦a\n\nb¦', 'a\n\nb\\(¦\\)'],
    ['¦a $x$¦', 'a $x$\\(¦\\)']
  ])
  check((s) => mathSpec(s, true), [
    ['¦', '\\[ ¦ \\]'],
    ['¦a+b¦', '\\[\n  a+b¦\n\\]'],
    ['a¦ b', 'a\n\\[ ¦ \\]\n b'],
    ['\\begin{tabular}{l}\na¦\n\\end{tabular}', '\\begin{tabular}{l}\na\n\\end{tabular}\n\\[ ¦ \\]']
  ])
})

test('letters get tables and pictures without floats', () => {
  const doc = '\\documentclass{letter}\n\\usepackage{graphicx}\n\\begin{document}\n¦\\end{document}'
  const table = stateOf(doc).update(tableSpec(stateOf(doc), 2, 2)).state.doc.toString()
  assert.ok(table.includes('\\begin{center}') && !table.includes('{table}') && !table.includes('\\caption'))
  const figure = stateOf(doc).update(figureSpec(stateOf(doc), 'a.png')).state.doc.toString()
  assert.ok(figure.includes('\\includegraphics') && !figure.includes('{figure}'))
  const article = stateOf(`¦${PRE}`)
  const floated = article.update(figureSpec(article, 'img/my plot.png')).state
  assert.ok(floated.doc.toString().startsWith('\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n\\begin{figure}'))
  assert.equal(floated.sliceDoc(floated.selection.main.from, floated.selection.main.to), 'Caption')
})

test('every command is one undo step', () => {
  const view = viewOf(stateOf('some te¦xt', history()))
  view.dispatch({ changes: { from: 7, insert: 'x' }, selection: { anchor: 8 }, userEvent: 'input.type' })
  toggleCommand(view, 'textbf')
  assert.equal(show(view.state), 'some \\textbf{tex¦xt}')
  undo(view)
  assert.equal(view.state.doc.toString(), 'some texxt')
})

function enter(doc: string, times = 1): string {
  const view = viewOf(stateOf(doc, visual))
  for (let i = 0; i < times; i++) assert.ok(visualKeymap.find((b: { key?: string }) => b.key === 'Enter').run(view), doc)
  return show(view.state)
}

test('Enter continues lists and leaves headings and bold text', () => {
  const cases: [string, string][] = [
    [list('  \\item One¦'), list('  \\item One\n  \\item ¦')],
    [list('  \\item One ¦two'), list('  \\item One \n  \\item ¦two')],
    [list('  \\item \\textbf{One¦}'), list('  \\item \\textbf{One}\n  \\item ¦')],
    [list('  \\item \\textbf{One ¦two}'), list('  \\item \\textbf{One }\n  \\item \\textbf{¦two}')],
    [list('  \\item One\n  \\item ¦'), `${list('  \\item One')}\n¦`],
    [list('  \\item ¦'), '¦'],
    [list('  \\item One\n  \\item ¦\n  \\item Two'), `${list('  \\item One')}\n¦\n${list('  \\item Two')}`],
    [list(`\\item One\n${list('\\item Two\n\\item ¦')}`), list(`\\item One\n${list('\\item Two')}\n\\item ¦`)],
    [list('\\item[A] One¦', 'description'), list('\\item[A] One\n\\item[¦] ', 'description')],
    ['\\section{Intro¦}', '\\section{Intro}\n¦'],
    ['\\section{Intro¦}\\label{a}\nText', '\\section{Intro}\\label{a}\n¦\nText'],
    ['\\section{In¦tro}\\label{a}', '\\section{In}\\label{a}\n¦tro'],
    ['\\section{A \\textbf{b ¦c}}', '\\section{A \\textbf{b }}\n\\textbf{¦c}'],
    ['\\section{¦Intro}', '\n\\section{¦Intro}'],
    ['\\section{¦}', '¦'],
    ['A \\textbf{bold¦} b', 'A \\textbf{bold}\n¦b'],
    ['A \\textbf{bo¦ld} b', 'A \\textbf{bo}\n\\textbf{¦ld} b']
  ]
  for (const [before, after] of cases) assert.equal(enter(before), after, JSON.stringify(before))
  assert.equal(enter('\\section{Intro¦}'), '\\section{Intro}\n¦')
})

test('Enter in the code editor only continues finished items', () => {
  const run = (doc: string) => {
    const view = viewOf(stateOf(doc))
    return continueList(view) ? show(view.state) : null
  }
  assert.equal(run(list('  \\item One¦')), list('  \\item One\n  \\item ¦'))
  assert.equal(run(list('  \\item One\n  \\item ¦')), `${list('  \\item One')}\n¦`)
  assert.equal(run(list('  \\item One¦ two')), null)
  assert.equal(run('\\section{Intro¦}'), null)
  assert.equal(run(list('\\item $x¦$')), null)
})

test('commands leave \\par and commands around text in one piece', () => {
  check((s) => formatSpec(s, 'textbf'), [
    ['¦{\\centering Research Associate\\par}¦', '{\\centering \\textbf{¦Research Associate¦}\\par}'],
    ['¦One\\par Two\\par¦', null]
  ])
  check((s) => headingSpec(s, 'section'), [
    ['{\\centering\\large Res¦earch\\par}', '\\section{\\centering\\large Research¦}'],
    ['One\\par T¦wo', null]
  ])
  check((s) => mathSpec(s, true), [['a \\underline{b¦c} d', 'a \\underline{bc}\n\\[ ¦ \\]\n d']])
})

test('nothing is inserted between the start of a list and its first item', () => {
  const doc = '\\begin{itemize}\n¦  \\item One\n\\end{itemize}'
  check((s) => mathSpec(s, false), [[doc, '\\begin{itemize}\n  \\item \\(¦\\)One\n\\end{itemize}']])
  check((s) => listSpec(s, 'enumerate'), [['A \\textbf{b¦} % note\n\\begin{itemize}¦\n  \\item One\n\\end{itemize}', 'A \\textbf{b} % note\n\\begin{itemize}\n  \\item One\n\\begin{enumerate}\n  \\item ¦\n\\end{enumerate}\n\\end{itemize}']])
})
