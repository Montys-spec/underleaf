import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EditorSelection, EditorState, type Extension, type TransactionSpec } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import ts from 'typescript'

/**
 * Lets tests import the renderer's editor code in Node: resolves the @shared alias and
 * extensionless imports the way Vite does, drops style sheets and compiles TypeScript.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const rendererUrl = pathToFileURL(path.join(root, 'src/renderer')).href

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('.css')) return { url: 'data:text/javascript,', shortCircuit: true }
    if (specifier.startsWith('@shared/')) return next(pathToFileURL(path.join(root, 'src/shared', `${specifier.slice(8)}.ts`)).href, context)
    if (specifier.startsWith('.') && context.parentURL?.startsWith(rendererUrl) && !path.extname(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
  load(url, context, next) {
    if (!url.startsWith(rendererUrl) || !url.endsWith('.ts')) return next(url, context)
    const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: false }
    })
    return { format: 'module', source: outputText, shortCircuit: true }
  }
})

/** Imports a module below src/renderer/src. Its types need the DOM, which the test project does not load. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const load = (file: string): Promise<any> => import(pathToFileURL(path.join(root, 'src/renderer/src', file)).href)

/** Reads `¦` as the cursor (or both ends of the selection) in a document. */
export function stateOf(marked: string, extensions: Extension = []): EditorState {
  const anchor = marked.indexOf('¦')
  const last = marked.lastIndexOf('¦')
  const doc = marked.replaceAll('¦', '')
  return EditorState.create({ doc, extensions, selection: EditorSelection.single(anchor, last > anchor ? last - 1 : anchor) })
}

/** The document with `¦` where the cursor is, or around the selection. */
export function show(state: EditorState): string {
  const { from, to, empty } = state.selection.main
  const s = state.doc.toString()
  return empty ? `${s.slice(0, from)}¦${s.slice(from)}` : `${s.slice(0, from)}¦${s.slice(from, to)}¦${s.slice(to)}`
}

export interface FakeView {
  state: EditorState
  dispatches: number
}

/** An EditorView without a DOM: enough for commands, and an instance so atomic ranges count. */
export function viewOf(state: EditorState): EditorView & FakeView {
  const view = Object.create(EditorView.prototype)
  const boundary = (pos: number, forward: boolean) => {
    let line = view.state.doc.lineAt(pos)
    let to = forward ? line.to : line.from
    // Rendered ranges are one unit, as in the real view.
    for (const ranges of view.state.facet(EditorView.atomicRanges).map((f: (v: EditorView) => { between: (a: number, b: number, f: (from: number, to: number) => void) => void }) => f(view)))
      ranges.between(to, to, (a: number, b: number) => void (a < to && b > to && (to = forward ? b : a)))
    line = view.state.doc.lineAt(to)
    return forward ? line.to : line.from
  }
  Object.defineProperties(view, {
    state: { value: state, writable: true },
    dispatches: { value: 0, writable: true },
    dispatch: {
      value: (...specs: (TransactionSpec | { state: EditorState })[]) => {
        const first = specs[0]
        view.state = 'state' in first && first.state instanceof EditorState ? first.state : view.state.update(...(specs as TransactionSpec[])).state
        view.dispatches++
      }
    },
    focus: { value: () => {} },
    lineWrapping: { value: false },
    moveVertically: { value: (r: unknown) => r },
    lineBlockAt: { value: (pos: number) => ({ from: boundary(pos, false), to: boundary(pos, true) }) },
    moveToLineBoundary: { value: (r: { head: number }, forward: boolean) => EditorSelection.cursor(boundary(r.head, forward)) }
  })
  return view
}
