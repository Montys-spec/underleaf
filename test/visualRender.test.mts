import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { EditorState } from '@codemirror/state'
import { EditorView, type WidgetType } from '@codemirror/view'
import { load, stateOf } from './helpers/renderer.mts'

const { renderSnippet } = await load('editor/visual/render.ts')
const { visualEditor } = await load('editor/visual/visual.ts')
const { parseVisual, readColor } = await import('../src/shared/visualParse.ts')
const extensions = visualEditor({ load: async () => null })
const ctx = { macros: {}, key: '', commands: {}, colors: {}, locale: 'en-US' }
const text = (html: string) => html.replace(/<br>/g, ' / ').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ')

/** What the visual editor shows: hidden source is left out, widgets appear as ‹Name›. */
export function page(state: EditorState): string {
  const doc = state.doc.toString()
  const replaced: { from: number; to: number; widget?: WidgetType }[] = []
  for (const set of state.facet(EditorView.decorations)) {
    if (typeof set === 'function') continue
    set.between(0, doc.length, (from, to, deco) => {
      if (deco.spec.widget || (to > from && !deco.spec.class && !deco.spec.attributes)) replaced.push({ from, to, widget: deco.spec.widget })
    })
  }
  replaced.sort((a, b) => a.from - b.from || Number(a.to > a.from) - Number(b.to > b.from) || b.to - a.to)
  let out = ''
  let at = 0
  for (const r of replaced) {
    if (r.from < at) continue
    out += doc.slice(at, r.from)
    const w = r.widget as (WidgetType & { text?: string; html?: string }) | undefined
    if (w) out += w.constructor.name === 'MacroWidget' ? `‹${text(w.html!)}›` : w.constructor.name === 'TextWidget' ? w.text : w.constructor.name === 'BulletWidget' ? `${text(w.html!)} ` : `‹${w.constructor.name.replace('Widget', '')}›`
    at = r.to
  }
  return out + doc.slice(at)
}

const seen = (doc: string) => page(stateOf(`${doc}\n\n¦`, extensions)).trimEnd()

test('snippets show every command they do not know as source', () => {
  const cases: [string, string, boolean][] = [
    ['Phone \\textbar{} Mail', 'Phone | Mail', true],
    ['A \\textendash{} B \\euro{} 5 \\S 4 \\textbullet', 'A – B € 5 §4 •', true],
    ['\\textcolor{gray}{Bern}', 'Bern', true],
    ['\\rule{0pt}{2.6ex}Text', 'Text', true],
    ['\\multirow{2}{*}{Multi}', 'Multi', true],
    ['\\cellcolor{gray!20}x', 'x', true],
    ['\\parbox{5cm}{x}', 'x', true],
    ['{\\bfseries b} c', 'b c', true],
    ['\\mystery{x} y', '\\mystery{x} y', false],
    ['\\mystery', '\\mystery', false],
    ['\\constructor{x}', '\\constructor{x}', false],
    ['a \\\\ b', 'a  / b', true],
    ['\\begin{itemize}\\item q \\item r\\end{itemize}', '• q  / • r', true],
    ['\\begin{odd}x\\end{odd}', '\\begin{odd}x\\end{odd}', false],
    ['<b>&"\\&', '&lt;b&gt;&amp;&quot;&amp;', true]
  ]
  for (const [tex, shown, complete] of cases) {
    const r = renderSnippet(tex, ctx)
    assert.deepEqual([text(r.html), r.complete], [shown, complete], tex)
  }
})

test('snippets close every tag they open', () => {
  for (const tex of ['\\bfseries a \\hfill b \\itshape c \\\\ d', '{\\large a {\\bfseries b} c', '\\textbf{a \\hfill b}', '\\hfill a \\hfill b']) {
    const { html } = renderSnippet(tex, ctx)
    assert.equal((html.match(/<(?!\/|br)/g) ?? []).length, (html.match(/<\//g) ?? []).length, tex)
  }
})

test('nothing LaTeX prints disappears from the page', () => {
  assert.equal(seen('\\begin{document}\\maketitle Hello there'), '‹Preamble›‹Title› Hello there')
  assert.equal(seen('\\begin{document} % note\nHello'), '‹Preamble›\nHello')
  assert.equal(seen('a \\textbf{} b'), 'a \\textbf{} b')
  // Text next to a table is drawn with it; text that cannot be drawn keeps the parts in place.
  const table = (extra: string) => `\\begin{table}\n\\centering\n\\begin{tabular}{l}\nA\n\\end{tabular}\n${extra}\n\\end{table}`
  assert.equal(seen(table('\\small Source: own.')), '‹Float›')
  assert.match(seen(table('\\mystery{Source}')), /\\mystery\{Source\}/)
  assert.match(seen(table('\\caption{A}\n\\caption{B}')), /Caption: A\nCaption: B/)
  assert.equal(seen('\\begin{figure}\n\\begin{tikzpicture}\n\\draw (0,0);\n\\end{tikzpicture}\n\\end{figure}'), '‹Float›')
})

test('setup code of a CV stays off the page', () => {
  assert.equal(seen('\\begin{itemize}[leftmargin=*]\n\\item One\n\\end{itemize}').trim(), '• One')
  assert.equal(seen('\\begin{minipage}[t]{0.5\\textwidth}\nText\n\\end{minipage}').trim(), 'Text')
  assert.equal(seen('Street 1 \\\\ 8000 Zurich'), 'Street 1 ‹Break›8000 Zurich')
  assert.equal(seen('Tel\\hspace{1cm}Mail'), 'Tel‹Space›Mail')
  assert.equal(seen('\\rule{0pt}{3ex}Text \\rule{4cm}{0.4pt}'), 'Text ‹Rule›')
  assert.equal(seen('\\begin{itemize}\n\\item[] None\n\\end{itemize}').trim(), 'None')
})

/** The marks over a piece of the page, as classes and styles. */
function marks(source: string, word: string): string[] {
  const state = stateOf(`${source}\n\n¦`, extensions)
  const at = state.doc.toString().indexOf(word)
  const out: string[] = []
  for (const set of state.facet(EditorView.decorations)) {
    if (typeof set === 'function') continue
    set.between(at, at + 1, (from, to, deco) => {
      if (to > at && from <= at && !deco.spec.widget && (deco.spec.class || deco.spec.attributes?.style)) out.push([deco.spec.class, deco.spec.attributes?.style].filter(Boolean).join(' '))
    })
  }
  return out
}

test('declarations apply to the end of their group or environment', () => {
  assert.equal(seen('\\begin{center}\n    \\textbf{\\Huge \\scshape Anna} \\\\\n    \\small Phone\n\\end{center}\nAfter').trim(), 'Anna \nPhone\n\nAfter')
  const cv = '\\begin{center}\n\\textbf{\\Huge \\scshape Anna} \\\\\n\\small Phone\n\\end{center}\nAfter'
  assert.deepEqual(marks(cv, 'Anna').sort(), ['cm-v-bold', 'cm-v-smallcaps', 'font-size: 1.85em'])
  assert.deepEqual(marks(cv, 'Phone'), ['font-size: 0.90em'])
  assert.deepEqual(marks(cv, 'After'), [])
  // Sizes are relative to what is around them, and a new one replaces the last.
  assert.deepEqual(marks('{\\large a {\\small b} c}', 'b}'), ['font-size: 1.20em', 'font-size: 0.75em'])
  assert.deepEqual(marks('\\large one \\small two', 'two'), ['font-size: 0.90em'])
  assert.deepEqual(marks('\\bfseries one \\normalfont two', 'two'), [])
  assert.deepEqual(marks('\\textcolor{red}{one} \\color{blue} two', 'two'), ['cm-v-color --tex-color: #0000ff'])
})

test('colours are read from xcolor names, mixes and models', () => {
  const colors = { accent: '#1f4e79' }
  assert.equal(readColor('accent', undefined, colors), '#1f4e79')
  assert.equal(readColor('red!50', undefined, colors), '#ff8080')
  assert.equal(readColor('blue!50!black', undefined, colors), '#000080')
  assert.equal(readColor('0.5', 'gray', colors), '#808080')
  assert.equal(readColor('1,0,0', 'rgb', colors), '#ff0000')
  for (const bad of ['nope', 'red;background:url(x)', 'red!x', '__proto__', '']) assert.equal(readColor(bad, undefined, colors), null)
  assert.equal(readColor('zzzzzz', 'HTML', colors), null)
})

test('commands of the document show what they print', () => {
  const own = (definitions: string, body: string) => seen(`${definitions}\n\\begin{document}\n${body}`).replace('‹Preamble›\n', '')
  const heading = '\\newcommand{\\cvsection}[1]{\\vspace{6pt}{\\color{accent}\\large\\bfseries #1}\\par\\hrule\\vspace{4pt}}'
  assert.equal(own(heading, '\\cvsection{Experience}'), 'Experience')
  const [section] = parseVisual(`${heading}\n\\begin{document}\n\\cvsection{Experience}`).nodes
  assert.deepEqual(section.kind === 'section' && [section.level, section.rule], [2, true])
  // A heading that prints more than its argument is not taken for one.
  assert.equal(own('\\newcommand{\\mysection}[1]{\\textbf{Part: #1}}', '\\mysection{One}'), '‹Part: One›')
  assert.equal(own('\\newcommand{\\entry}[4]{\\textbf{#1} \\hfill #2\\\\ \\textit{#3} \\hfill #4\\par}', '\\entry{Bank}{2020}{Analyst}{Bern}'), '‹Bank 2020 / Analyst Bern›')
  assert.equal(own('\\newcommand{\\eg}{e.g.}', 'See \\eg{} this'), 'See ‹e.g.› this')
  assert.equal(own('\\newcommand{\\by}[2][A]{#1 by #2}', '\\by{B} \\by[C]{D}'), '‹A by B› ‹C by D›')
  // What cannot be drawn shows the arguments under the command's name.
  assert.equal(own('\\newcommand{\\odd}[2]{\\mystery{#1}{#2}}', '\\odd{One}{\\textbf{Two}}'), '‹oddOne·Two›')
  assert.equal(own('\\newcommand{\\start}{\\begin{odd}}', '\\start text'), '\\start text')
  // Starting or ending a list prints nothing, but sets the bullets of what follows.
  const lists = '\\newcommand{\\listStart}{\\begin{itemize}[leftmargin=0.15in, label={--}]}\n\\newcommand{\\listEnd}{\\end{itemize}\\vspace{-5pt}}\n\\newcommand{\\entry}[1]{\n  \\item\\small{\n    {#1 \\vspace{-2pt}}\n  }\n}'
  assert.equal(own(lists, '\\listStart\n\\entry{One}\n\\listEnd\nText').replace(/\s+/g, ' '), ' ‹– One › Text')
  assert.equal(own('', '\\undefinedthing{One}'), '\\undefinedthing{One}')
  // Definitions that call themselves or each other end.
  assert.match(own('\\newcommand{\\loop}{\\loop\\loop\\loop}', '\\loop x'), /x$/)
  assert.match(own('\\newcommand{\\aa}{\\bb\\bb\\bb\\bb}\\newcommand{\\bb}{\\cc\\cc\\cc\\cc}\\newcommand{\\cc}{\\aa\\aa\\aa}', '\\bb x'), /x$/)
})

test('letters show their address, closing and signature', () => {
  const letter = '\\documentclass{letter}\n\\usepackage[ngerman]{babel}\n\\signature{Anna}\n\\address{Weg 1 \\\\ Bern}\n\\begin{document}\n\\begin{letter}{Frau Muster \\\\ Zug}\n\\opening{Guten Tag,}\nText\n\\closing{Gruss,}\n\\encl{CV}\n\\end{letter}\n\\end{document}'
  assert.equal(seen(letter), '‹Preamble›\n‹Letter›Frau Muster ‹Break›Zug\nGuten Tag,\nText\nGruss,‹Letter›\nAnlage(n): CV')
  assert.equal(parseVisual(letter).locale, 'de-DE')
})

test('braces that only group are hidden, arguments of unknown commands are not', () => {
  assert.equal(seen('a {b c} d'), 'a b c d')
  assert.equal(seen('\\small{\\textbf{Languages}{: Java}}'), 'Languages: Java')
  assert.equal(seen('\\odd{a}[x]{b} {c}'), '\\odd{a}[x]{b} c')
})

test('indentation and setup code are not part of the page', () => {
  assert.equal(seen('  One\n\t two\n    three'), 'One\ntwo\nthree')
  assert.equal(seen('\\setlength\\parindent{0pt}\\itemsep0pt\\setlength{\\parskip}{1em}\nText'), '\nText')
  assert.equal(seen('\\renewcommand{\\arraystretch}{1.2}\n\\pagenumbering{roman}\nText'), '\n\nText')
  assert.equal(seen('\\tableofcontents\n\\bibliography{refs}'), '‹Contents›\n‹Contents›')
  // Code keeps its indentation, and so does the line the cursor is in the indentation of.
  assert.match(seen('\\begin{verbatim}\n  a\n\\end{verbatim}'), /\n {2}a\n/)
  assert.equal(page(stateOf(' ¦ One\n  two', extensions)), '  One\ntwo')
})

test('an environment marker without its partner stays in view', () => {
  assert.equal(seen('One\n\\end{figure}\nTwo'), 'One\n\\end{figure}\nTwo')
  assert.equal(seen('\\begin{center}\nOne'), '\\begin{center}\nOne')
  const [open, inner, close] = parseVisual('\\begin{center}\n\\begin{quote}\nOne\n\\end{center}').nodes
  assert.deepEqual([open, inner, close].map((n) => (n.kind === 'begin' || n.kind === 'end') && !!n.stray), [false, true, false])
  assert.equal(seen('\\documentclass{article}\n\\begin{document}\nOne\n\\end{document}').includes('\\end'), false)
})
