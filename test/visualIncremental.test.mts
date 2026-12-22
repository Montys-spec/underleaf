import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EditorSelection, EditorState } from '@codemirror/state'
import { type Decoration, EditorView } from '@codemirror/view'
import { parseVisual } from '../src/shared/visualParse.ts'
import { load } from './helpers/renderer.mts'

const { visualEditor } = await load('editor/visual/visual.ts')
const { shiftParse, regionAround } = await load('editor/visual/incremental.ts')
const extensions = visualEditor({ load: async () => null })

const PIECES = [
  'Some plain text with a few words.\nAnd a second line, number 12.',
  '\\section{A \\emph{title} here}\\label{sec:a}\nText after.',
  '\\begin{itemize}\n  \\item One \\textbf{bold text} two\n    goes on\n\n  \\item[x] Three\n  \\begin{enumerate}\n    \\item Inner\n  \\end{enumerate}\n\\end{itemize}',
  '\\begin{center}\n  Centred \\small words \\bfseries bold\n\n  and {\\large more words} here\n\\end{center}',
  '\\begin{table}\n  \\centering\n  \\begin{tabular}{ll}\n    A & B \\\\\n  \\end{tabular}\n  \\caption{A caption with words}\n\\end{table}',
  '% ==========\n% Heading comment\n% ==========\nText',
  '\\noindent Left side \\hfill right side\\\\\nStreet 1 \\\\ Town 2 \\hspace{1cm} end',
  '\\begin{theorem}[Name]\nBody of it $x^2$ and more.\n\n\\[ a = b \\]\n\n\\end{theorem}',
  '\\begin{verbatim}\n  code here\n\\end{verbatim}\ntext',
  '\\vspace{4pt}\\centering\n\nQuiet \\cite{key} and \\ref{x} words\\footnote{A note with text}.',
  '\\cvsection{Work}\n\\entry{One}{Two words} \\textcolor{red}{red words} \\unknown{some args}',
  '\\begin{letter}{Mrs One \\\\ Street}\n\\opening{Dear you,}\nWords.\n\\closing{Yours,}\n\\end{letter}',
  '\\tableofcontents\n\\title{A title set late}\n\\maketitle\n\\newpage\nNext "page -- with ``quotes\'\' and \\"a accents',
  // Broken on purpose.
  '\\begin{quote}\nnever ends',
  '\\end{itemize} stray {brace \\textbf{open',
  '\\color{blue} to the end'
]
const PREAMBLE = '\\documentclass{letter}\n\\signature{Me}\n\\newcommand{\\cvsection}[1]{{\\large #1}\\par\\hrule}\n\\newcommand{\\entry}[2]{\\textbf{#1} \\hfill #2}\n\\begin{document}\n'

function random(seed: number): (below: number) => number {
  let s = seed
  return (below) => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), s | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) % Math.max(1, below)
  }
}

/** Everything the page is drawn from, in order. */
function drawing(state: EditorState): string[] {
  const out: string[] = []
  const describe = (d: Decoration) => {
    const { widget, ...spec } = d.spec
    return JSON.stringify([d.startSide, spec, widget && [widget.constructor.name, { ...widget, revealAt: 0, ctx: 0 }]])
  }
  const sets = [...state.facet(EditorView.decorations), ...state.facet(EditorView.outerDecorations)]
  for (const set of sets) if (typeof set !== 'function') for (const it = set.iter(); it.value; it.next()) out.push(`${it.from}-${it.to} ${describe(it.value)}`)
  const view = Object.create(EditorView.prototype, { state: { value: state } }) as EditorView
  for (const get of state.facet(EditorView.atomicRanges)) for (const it = get(view).iter(); it.value; it.next()) out.push(`atomic ${it.from}-${it.to}`)
  return out
}

/** deepEqual, but reporting only what differs. */
function same(actual: string[], expected: string[], where: string): void {
  const have = new Set(actual)
  const want = new Set(expected)
  if (actual.join('\n') === expected.join('\n')) return
  assert.fail(`${where.slice(-700)}\nonly here: ${actual.filter((x) => !want.has(x)).join('\n  ')}\nonly when starting over: ${expected.filter((x) => !have.has(x)).join('\n  ')}`)
}

function someDocument(next: (below: number) => number, broken: boolean): string {
  const count = 3 + next(9)
  const pieces = Array.from({ length: count }, () => PIECES[next(broken ? PIECES.length : PIECES.length - 3)])
  return (next(4) ? PREAMBLE : '') + pieces.join(next(5) ? '\n\n' : '\n') + '\n'
}

test('typing and moving the cursor draw what starting over would', () => {
  const next = random(5)
  const insertions = ['a', 'b c', ' ', '1', '.', 'word', '\\', '{', '}', '$', '%', '-', '\n', '\n\n', '~', '\\textbf{x}', "'"]
  for (let run = 0; run < 250; run++) {
    let state = EditorState.create({ doc: someDocument(next, run % 3 === 0), extensions })
    for (let step = 0; step < 14; step++) {
      const pos = next(state.doc.length + 1)
      const kind = next(6)
      const before = state.doc.toString()
      if (kind < 3) state = state.update({ selection: kind || next(2) ? EditorSelection.cursor(pos) : EditorSelection.range(pos, next(state.doc.length + 1)) }).state
      else {
        // Edits at the cursor, like typing, and now and then somewhere else.
        const at = next(4) ? state.selection.main.head : pos
        const insert = kind === 5 ? '' : insertions[next(next(2) ? 6 : insertions.length)]
        const to = kind === 5 ? Math.min(state.doc.length, at + 1 + next(2)) : at
        state = state.update({ changes: { from: at, to, insert }, selection: next(5) ? { anchor: at + insert.length } : undefined }).state
      }
      const fresh = EditorState.create({ doc: state.doc, selection: state.selection, extensions })
      same(drawing(state), drawing(fresh), `run ${run}, step ${step}: ${JSON.stringify(before)} -> ${JSON.stringify(state.doc.toString())} at ${state.selection.main.anchor}-${state.selection.main.head}`)
    }
  }
})

test('a shifted parse equals a new one', () => {
  const next = random(11)
  let shifted = 0
  for (let run = 0; run < 1500; run++) {
    const state = EditorState.create({ doc: someDocument(next, run % 3 === 0) })
    const from = next(state.doc.length)
    const change = state.update({ changes: next(3) ? { from, insert: ['a', '7', ' x', ', '][next(4)] } : { from, to: Math.min(state.doc.length, from + 1 + next(3)) } })
    const parse = shiftParse(parseVisual(state.doc.toString()), state.doc, change.changes)
    if (!parse) continue
    shifted++
    assert.deepEqual(parse, parseVisual(change.state.doc.toString()), `${JSON.stringify(change.state.doc.toString())} at ${from}`)
  }
  assert.ok(shifted > 200, `only ${shifted} changes were shifted`)
})

test('ordinary paragraphs are drawn on their own', () => {
  const text = 'One\n\nTwo\nlines\n\n\\begin{center}\na\n\nb\n\\end{center}\n\nLast'
  const doc = EditorState.create({ doc: text }).doc
  const region = (at: string) => {
    const { from, to } = regionAround(doc, parseVisual(text), text.indexOf(at), text.indexOf(at))
    return text.slice(from, to).trim()
  }
  assert.equal(region('lines'), 'Two\nlines')
  assert.equal(region('b\n'), '\\begin{center}\na\n\nb\n\\end{center}')
  assert.equal(region('Last'), 'Last')
})
