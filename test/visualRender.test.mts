import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { EditorState } from '@codemirror/state'
import { EditorView, type WidgetType } from '@codemirror/view'
import { load, stateOf } from './helpers/renderer.mts'

const { renderSnippet } = await load('editor/visual/render.ts')
const { visualEditor } = await load('editor/visual/visual.ts')
const extensions = visualEditor({ load: async () => null })
const ctx = { macros: {}, key: '', commands: {}, colors: {} }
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
  replaced.sort((a, b) => a.from - b.from || b.to - a.to)
  let out = ''
  let at = 0
  for (const r of replaced) {
    if (r.from < at) continue
    out += doc.slice(at, r.from)
    const w = r.widget as (WidgetType & { text?: string; html?: string }) | undefined
    if (w) out += w.constructor.name === 'TextWidget' ? w.text : w.constructor.name === 'BulletWidget' ? `${text(w.html!)} ` : `‹${w.constructor.name.replace('Widget', '')}›`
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
