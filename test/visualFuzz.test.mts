import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EditorSelection, EditorState } from '@codemirror/state'
import { groupEnd, parseVisual } from '../src/shared/visualParse.ts'
import { load } from './helpers/renderer.mts'

const { visualEditor } = await load('editor/visual/visual.ts')
const { planDelete, planEnter } = await load('editor/visual/edits.ts')
const { formatSpec, headingSpec, listSpec, mathSpec, linkSpec } = await load('editor/commands.ts')
const extensions = visualEditor({ load: async () => null })

const PREAMBLE = '\\documentclass[11pt]{article}\n\\usepackage{xcolor}\n\\definecolor{accent}{HTML}{1F4E79}\n\\newcommand{\\cvsection}[1]{{\\color{accent}\\large\\bfseries #1}\\par\\hrule}\n\\newcommand{\\cventry}[4]{\\textbf{#1} \\hfill #2\\\\ \\textit{#3} \\hfill #4\\par}\n\\begin{document}\n'
const BODY = `\\begin{center}
    \\textbf{\\Huge \\scshape Anna Beispiel} \\\\ \\vspace{1pt}
    \\small +41 79 $|$ \\href{mailto:a@b.c}{\\underline{a@b.c}} Z\\"urich
\\end{center}

{\\centering\\Large\\bfseries Research Associate\\par}

\\cvsection{Experience}
\\textbf{Example Bank AG} \\hfill 2021--2024\\\\
\\textit{Senior \\textbf{Analyst}} \\hfill Bern % note
\\begin{itemize}[leftmargin=*]
  \\item Led \\textcolor{accent}{12 projects} for R\\&D
    over two lines
  \\item Cut $x^2$ costs by 30\\%
  \\begin{enumerate}
    \\item Inner \\emph{one}
  \\end{enumerate}
\\end{itemize}

\\cventry{Policy Institute}{2019}{Analyst}{Bern}
\\section{Education}\\label{sec:edu}
\\begin{table}[ht]
  \\begin{tabular}{ll}
    A & \\textbf{B} \\\\
    C & D \\\\
  \\end{tabular}
  \\caption{Marks}
\\end{table}
\\noindent\\rule{4cm}{0.4pt} Signature
\\[ a = b \\]
See \\cite{x} and \\verb|a{b|, ok.
`

/** A repeatable source of random numbers. */
function random(seed: number): (below: number) => number {
  let s = seed
  return (below) => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), s | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) % Math.max(1, below)
  }
}

const plain = (text: string) => text.replace(/\\verb\|[^|]*\|/g, '')
const balanced = (text: string) => groupEnd(`{${plain(text)}\n}`, 0) === plain(text).length + 3

/** The \begin and \end names that do not pair up. */
function unpaired(text: string): string[] {
  const open: string[] = []
  const bad: string[] = []
  for (const [, kind, name] of text.replace(/(^|[^\\])%[^\n]*/g, '$1').matchAll(/\\(begin|end)\{(\w+)\}/g)) {
    if (kind === 'begin') open.push(name)
    else if (open[open.length - 1] === name) open.pop()
    else bad.push(name)
  }
  return [...open, ...bad].filter((name) => name !== 'document')
}

const actions: [string, (s: EditorState) => unknown][] = [
  ...(['char', 'word', 'line'] as const).flatMap((unit) => [true, false].map((forward): [string, (s: EditorState) => unknown] => [`delete ${unit} ${forward ? 'forward' : 'backward'}`, (s) => planDelete(s, parseVisual(s.doc.toString()), forward, unit)])),
  ['enter', (s) => planEnter(s, parseVisual(s.doc.toString()))],
  ['bold', (s) => formatSpec(s, 'textbf')],
  ['italic', (s) => formatSpec(s, 'textit')],
  ['section', (s) => headingSpec(s, 'section')],
  ['text', (s) => headingSpec(s, '')],
  ['list', (s) => listSpec(s, 'itemize')],
  ['math', (s) => mathSpec(s, false)],
  ['link', (s) => linkSpec(s)]
]

test('no key or command leaves half a command or environment behind', () => {
  const next = random(20261222)
  let edits = 0
  for (let run = 0; run < 120; run++) {
    let state = EditorState.create({ doc: `${PREAMBLE}${BODY}\\end{document}\n`, extensions })
    for (let step = 0; step < 12; step++) {
      const start = state.doc.toString().indexOf('\\begin{document}')
      const end = state.doc.toString().lastIndexOf('\\end{document}')
      const anchor = start + next(end - start)
      const head = next(3) ? anchor : Math.min(end, anchor + next(120))
      // A cursor in the preamble edits code as code.
      if (anchor === head && anchor <= start + '\\begin{document}'.length) continue
      state = state.update({ selection: EditorSelection.range(anchor, head) }).state
      const [name, plan] = actions[next(actions.length)]
      const before = state.doc.toString()
      const where = `${name} at ${JSON.stringify(`${before.slice(Math.max(0, anchor - 40), anchor)}¦${before.slice(anchor, head)}¦${before.slice(head, head + 40)}`)}`
      const spec = plan(state)
      if (!spec || spec === 'nothing') continue
      state = state.update(spec).state
      const after = state.doc.toString()
      edits++
      assert.ok(after.startsWith(PREAMBLE.slice(0, -20)), `${where} changed the preamble`)
      assert.ok(balanced(after), `${where} left unbalanced braces:\n${after}`)
      assert.deepEqual(unpaired(after), [], `${where} left environments open:\n${after}`)
    }
  }
  assert.ok(edits > 500, `only ${edits} edits were made`)
})

test('every prefix of a document renders', () => {
  const doc = PREAMBLE + BODY
  for (let end = 0; end <= doc.length; end += 3) {
    const state = EditorState.create({ doc: doc.slice(0, end), extensions, selection: { anchor: end } })
    state.update({ selection: { anchor: Math.max(0, end - 30) } }).state.field
  }
})
