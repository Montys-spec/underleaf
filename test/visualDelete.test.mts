import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deleteLine } from '@codemirror/commands'
import type { KeyBinding } from '@codemirror/view'
import { load, show, stateOf, viewOf } from './helpers/renderer.mts'

const { visualEditor, visualKeymap, initialCursor, toggleFold, preambleFolded } = await load('editor/visual/visual.ts')
const extensions = visualEditor({ load: async () => null })

const PRE = '\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\n'
const END = '\n\\end{document}'

/** Presses keys in the visual editor and returns the document with the cursor marked. */
function press(doc: string, ...keys: string[]): string {
  const view = viewOf(stateOf(doc, extensions))
  for (const key of keys) {
    const binding = (visualKeymap as KeyBinding[]).find((b) => (b.mac ?? b.key) === key)
    assert.ok(binding, key)
    binding.run!(view)
  }
  return show(view.state)
}

const KEYS = ['Backspace', 'Delete', 'Alt-Backspace', 'Alt-Delete', 'Mod-Backspace', 'Mod-Delete', 'Ctrl-h', 'Ctrl-d', 'Ctrl-Alt-h', 'Ctrl-k']

test('no deletion reaches into the folded preamble', () => {
  for (const key of KEYS) {
    const after = press(`¦${PRE}Hello${END}`, key)
    assert.ok(after === `${PRE}¦Hello${END}` || (/Backspace|h$/.test(key) && after === `¦${PRE}Hello${END}`), `${key} at the start of the file: ${after}`)
  }
  for (const key of ['Backspace', 'Alt-Backspace', 'Mod-Backspace']) assert.equal(press(`${PRE}¦Hello${END}`, key), `${PRE}¦Hello${END}`, key)
  assert.equal(press(`${PRE}¦\nHello${END}`, 'Backspace'), `${PRE}¦Hello${END}`)

  const view = viewOf(stateOf(`¦${PRE}Hello${END}`, extensions))
  deleteLine(view)
  assert.equal(show(view.state), `${PRE}¦Hello${END}`)
})

test('the cursor starts below the preamble, where it shows no source', () => {
  const start = (doc: string) => {
    const state = stateOf(doc, extensions)
    const pos = initialCursor(state)
    return pos === null ? null : show(state.update({ selection: { anchor: pos } }).state)
  }
  assert.equal(start(`¦${PRE}Hello${END}`), `${PRE}¦Hello${END}`)
  assert.equal(start(`¦${PRE}\\maketitle\n\\begin{center}\nName\n\\end{center}${END}`), `${PRE}\\maketitle\n\\begin{center}\n¦Name\n\\end{center}${END}`)
  assert.equal(start('¦No preamble'), null)
  assert.equal(start(`${PRE}Hel¦lo${END}`), null)
})

test('the preamble closes even while the cursor is in it', () => {
  const view = viewOf(stateOf(`\\documentclass{art¦icle}\n\\begin{document}\nHello${END}`, extensions))
  assert.equal(preambleFolded(view.state), false)
  toggleFold(view)
  assert.equal(preambleFolded(view.state), true)
  assert.equal(show(view.state), `\\documentclass{article}\n\\begin{document}\n¦Hello${END}`)
  toggleFold(view)
  assert.equal(preambleFolded(view.state), false)
  toggleFold(view)
  assert.equal(preambleFolded(view.state), true)
})

test('moving to the top of the file stays on the page', () => {
  const state = stateOf(`${PRE}Hel¦lo${END}`, extensions)
  assert.equal(show(state.update({ selection: { anchor: 0 }, userEvent: 'select' }).state), `${PRE}¦Hello${END}`)
  assert.equal(show(state.update({ selection: { anchor: 0 } }).state), `¦${PRE}Hello${END}`)
})

const BLOCK_SOURCES = {
  equation: '\\[\n  a+b\n  \\]',
  tabular: '\\begin{tabular}{l}\n  Important \\\\\n  \\end{tabular}',
  figure: '\\begin{figure}\n  \\includegraphics{x}\n  \\caption{C}\n  \\end{figure}',
  rule: '\\rule{4cm}{1pt}'
}

test('rendered blocks are selected before they are deleted', () => {
  for (const [name, source] of Object.entries(BLOCK_SOURCES)) {
    for (const indent of ['', '  ', '        ']) {
      const doc = (a: string, b: string, c = '') => `Text${a}\n${indent}${b}${source}${b}${c}\nafter`
      const selected = `Text\n${indent}¦${source}¦\nafter`
      assert.equal(press(doc('¦', ''), 'Delete'), selected, `${name}: Delete above`)
      assert.equal(press(`Text\n¦${indent}${source}\nafter`, 'Delete'), selected, `${name}: Delete at its line start`)
      assert.equal(press(`Text\n${indent}${source}¦\nafter`, 'Backspace'), selected, `${name}: Backspace at its end`)
      assert.equal(press(`Text\n${indent}${source}\n¦after`, 'Backspace'), selected, `${name}: Backspace below`)
      assert.equal(press(`Text\n${indent}${source}\n¦\nafter`, 'Backspace'), selected, `${name}: Backspace on the empty line below`)
      assert.equal(press(`Text\n${indent}${source}\n¦after`, 'Backspace', 'Backspace'), `Text\n${indent}¦\nafter`, `${name}: twice`)
      for (const key of KEYS) {
        // A rule is a single line of source, which line deletion may take as a whole.
        if (name === 'rule' && /^Mod|k$/.test(key)) continue
        for (const at of [`Text¦\n${indent}${source}\nafter`, `Text\n¦${indent}${source}\nafter`, `Text\n${indent}${source}  ¦\nafter`, `Text\n${indent}${source}\n¦after`]) {
          assert.ok(press(at, key).replaceAll('¦', '').includes(source), `${name}: ${key} at ${JSON.stringify(at)}`)
        }
      }
    }
  }
})

test('character deletion steps over markup', () => {
  const cases: [string, string, string][] = [
    ['A \\textbf{bold}¦ next', 'Backspace', 'A \\textbf{bol¦} next'],
    ['A ¦\\textbf{bold} next', 'Delete', 'A ¦\\textbf{old} next'],
    ['A \\textbf{¦bold} next', 'Backspace', 'A¦\\textbf{bold} next'],
    ['A \\textbf{bold¦} next', 'Delete', 'A \\textbf{bold¦}next'],
    ['A \\textbf{\\emph{ab}}¦', 'Backspace', 'A \\textbf{\\emph{a¦}}'],
    ['A \\textbf{a}¦ b', 'Backspace', 'A ¦ b'],
    ['A \\textbf{a¦} b', 'Backspace', 'A \\textbf{¦} b'],
    ['A \\textbf{¦} b', 'Backspace', 'A ¦ b'],
    ['A \\textbf{}¦ b', 'Backspace', 'A ¦ b'],
    ['A $x$¦', 'Backspace', 'A ¦'],
    ['A $x+y$¦', 'Backspace', 'A $x+¦$'],
    ['{\\bfseries\\large Name}¦', 'Backspace', '{\\bfseries\\large Nam¦}'],
    ['R\\&¦D', 'Backspace', 'R¦D'],
    ['R¦\\&D', 'Delete', 'R¦D'],
    ['Z\\"u¦', 'Backspace', 'Z¦'],
    ['See \\ref{a}¦', 'Backspace', 'See ¦\\ref{a}¦'],
    ['See ¦\\cite{a}', 'Delete', 'See ¦\\cite{a}¦'],
    // Inside the command itself the source is being edited.
    ['A \\text¦bf{bold}', 'Backspace', 'A \\tex¦bf{bold}'],
    ['A \\textbf{bo¦ld}', 'Backspace', 'A \\textbf{b¦ld}'],
    ['plain¦ text', 'Backspace', 'plai¦ text']
  ]
  for (const [before, key, after] of cases) assert.equal(press(before, key), after, `${key}: ${before}`)
})

test('word deletion removes visible words, never half a command', () => {
  const cases: [string, string, string][] = [
    ['A \\textbf{bold} ¦next', 'Alt-Backspace', 'A ¦next'],
    ['x \\emph{two words} ¦', 'Alt-Backspace', 'x \\emph{two ¦}'],
    ['x \\emph{two words}¦', 'Alt-Backspace', 'x \\emph{two ¦}'],
    ['A ¦ \\textbf{bold} next', 'Alt-Delete', 'A ¦ next'],
    ['A ¦\\textbf{two words} next', 'Alt-Delete', 'A ¦\\textbf{ words} next'],
    ['un\\textbf{believ}able¦ x', 'Alt-Backspace', '¦ x'],
    ['Gr\\"usse¦', 'Alt-Backspace', '¦'],
    ['see \\ref{a} ¦', 'Alt-Backspace', 'see ¦'],
    ['\\item¦', 'Alt-Backspace', '\\¦'],
    ['one two¦', 'Alt-Backspace', 'one ¦']
  ]
  for (const [before, key, after] of cases) assert.equal(press(before, key), after, `${key}: ${before}`)
})

test('line deletion keeps the markup of what remains', () => {
  const cases: [string, string, string][] = [
    ['A \\textbf{one ¦two} b', 'Mod-Backspace', '\\textbf{¦two} b'],
    ['A \\textbf{one ¦two} b', 'Mod-Delete', 'A \\textbf{one ¦}'],
    ['A \\textbf{one ¦two} b', 'Ctrl-k', 'A \\textbf{one ¦}'],
    ['A \\textbf{one} b¦ c', 'Mod-Backspace', '¦ c'],
    ['\\section{Intro¦}\\label{a}', 'Mod-Backspace', '\\section{¦}\\label{a}'],
    ['\\begin{itemize}\n\\item One two¦\n\\end{itemize}', 'Mod-Backspace', '\\begin{itemize}\n\\item ¦\n\\end{itemize}']
  ]
  for (const [before, key, after] of cases) assert.equal(press(before, key), after, `${key}: ${before}`)
})

test('deleting a selection keeps markup balanced', () => {
  const cases: [string, string][] = [
    ['aa ¦bb \\textbf{cc¦ dd}', 'aa ¦\\textbf{ dd}'],
    ['\\textbf{one ¦two} x¦ y', '\\textbf{one ¦} y'],
    ['a ¦b \\textbf{c} d¦ e', 'a ¦ e'],
    ['a \\textbf{¦bold¦} b', 'a \\textbf{¦} b'],
    ['a \\textbf{bold¦}¦ b', 'a \\textbf{bold¦ b'],
    ['\\begin{itemize}\n\\item One ¦two\n\\end{itemize}\nafter¦ more', '\\begin{itemize}\n\\item One ¦\\end{itemize} more'],
    // A marker without its partner is source like any other.
    ['One\n\\end{figure}¦\nTwo', 'One\n\\end{figure¦\nTwo'],
    ['One¦\n\\end{figure}¦\nTwo', 'One¦\nTwo'],
    ['One\n\\end{fig¦ure}\nT¦wo', 'One\n\\end{fig¦wo']
  ]
  for (const [before, after] of cases) assert.equal(press(before, 'Backspace'), after, before)
})

test('typing over or cutting a selection keeps markup balanced', () => {
  const apply = (doc: string, insert: string, userEvent: string) => {
    const state = stateOf(doc, extensions)
    const { from, to } = state.selection.main
    return show(state.update({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, userEvent }).state)
  }
  assert.equal(apply('aa ¦bb \\textbf{cc¦ dd}', 'X', 'input.type'), 'aa X¦\\textbf{ dd}')
  assert.equal(apply('aa ¦bb \\textbf{cc¦ dd}', '', 'delete.cut'), 'aa ¦\\textbf{ dd}')
  assert.equal(apply('a \\textbf{¦bold¦} b', 'X', 'input.type'), 'a \\textbf{X¦} b')
  assert.equal(apply('a ¦plain¦ b', 'X', 'input.paste'), 'a X¦ b')
})

test('headings, bullets, comments and environments at line edges', () => {
  const list = (body: string) => `\\begin{itemize}\n${body}\n\\end{itemize}`
  const cases: [string, string, string][] = [
    ['Para\n\\section{¦Intro}\\label{a}', 'Backspace', 'Para\n¦Intro\\label{a}'],
    ['\\section{Intro¦}\nText', 'Delete', '\\section{Intro¦}Text'],
    [list('  \\item One\n  \\item ¦Two'), 'Backspace', list('  \\item One¦Two')],
    [list('  \\item One¦\n  \\item Two'), 'Delete', list('  \\item One¦Two')],
    [list('  \\item One\n  \\item ¦'), 'Backspace', list('  \\item One¦')],
    [list('  \\item ¦One\n  \\item Two'), 'Backspace', `¦One\n${list('  \\item Two')}`],
    [list('  \\item ¦One'), 'Backspace', '¦One'],
    [`${list('\\item One')}\n¦After`, 'Backspace', `${list('\\item One¦')}\nAfter`],
    [`${list('\\item One')}\n¦\nAfter`, 'Backspace', `${list('\\item One¦')}\nAfter`],
    [list('\\item One¦'), 'Delete', list('\\item One¦')],
    ['% Sender\n¦My text', 'Backspace', '% Sender¦\nMy text'],
    ['Above\n% ======\n¦My text', 'Backspace', 'Above\n% ======¦\nMy text'],
    ['% Sender¦\nMy text', 'Delete', '% Sender¦\nMy text'],
    ['One\n¦Two', 'Backspace', 'One¦Two'],
    ['One\n  ¦Two', 'Backspace', 'One¦Two'],
    ['One\n\\textbf{¦Two}', 'Backspace', 'One\\textbf{¦Two}'],
    ['One¦\n\\textbf{Two}', 'Delete', 'One¦\\textbf{Two}']
  ]
  for (const [before, key, after] of cases) assert.equal(press(before, key), after, `${key}: ${JSON.stringify(before)}`)
})

test('a list never stays behind without items', () => {
  const list = (body: string) => `One\n\\begin{itemize}\n${body}\n\\end{itemize}\nTwo`
  const inner = '  \\begin{enumerate}\n    \\item Inner\n  \\end{enumerate}'
  for (const doc of [
    list('  \\item A¦\n' + inner.replace('Inner', 'Inner¦')),
    list('  \\item A\n¦' + inner.replace('Inner', 'Inner¦')),
    list('¦  \\item A\n  \\item B¦'),
    list('¦  \\item A\n  \\item B').replace('Two', 'Tw¦o'),
    list('¦  \\item A\n  \\item B¦ and more')
  ]) {
    const after = press(PRE + doc + END, 'Backspace')
    for (const [, body] of after.matchAll(/\\begin\{(?:itemize|enumerate)\}([\s\S]*?)\\end/g)) assert.match(body, /\\item/, `${doc}\n→\n${after}`)
    assert.equal(after.match(/\\begin\{/g)!.length, after.match(/\\end\{/g)!.length, after)
  }
})

test('Delete at the end of \\begin{itemize} keeps the first item', () => {
  const doc = `${PRE}\\begin{itemize}¦\n  \\item One\n\\end{itemize}${END}`
  for (const key of ['Delete', 'Alt-Delete']) assert.equal(press(doc, key), doc, key)
})

test('text that stays in a list keeps its bullet', () => {
  const inner = '  \\begin{enumerate}\n    \\item Inner\n  \\end{enumerate}\n\\end{itemize}'
  const doc = `${PRE}\\beg¦in{itemize}\n  \\item One\n  \\item Two ¦words\n${inner}${END}`
  assert.equal(press(doc, 'Backspace'), `${PRE}\\begin{itemize}¦\\item words\n${inner}${END}`)
})
