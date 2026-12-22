import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildSummary } from '../src/shared/buildStatus.ts'
import { nextIndex, treeKey, visibleRows } from '../src/shared/listNav.ts'
import { clampEditorShare, editorToolbarLayout, MIN_PANE, pdfToolbarLayout } from '../src/shared/paneLayout.ts'
import type { FileNode, LogEntry } from '../src/shared/types.ts'

const entry = (level: LogEntry['level']): LogEntry => ({ level, message: 'x' })

test('only a successful build is summarised as fine', () => {
  assert.deepEqual(buildSummary({ status: 'success', entries: [] }), { kind: 'ok', label: 'No problems' })
  assert.deepEqual(buildSummary({ status: 'success', entries: [entry('warning'), entry('typesetting')] }), { kind: 'warnings', label: '1 warning' })
  assert.deepEqual(buildSummary({ status: 'failure', entries: [entry('error'), entry('error')] }), { kind: 'errors', label: '2 errors' })
  assert.equal(buildSummary({ status: 'failure', entries: [] }).kind, 'failed')
  assert.equal(buildSummary({ status: 'failure', entries: [entry('error')], missingTex: true }).kind, 'no-tex')
  assert.equal(buildSummary({ status: 'cancelled', entries: [] }).kind, 'stopped')
})

test('list keys move, stop at the ends, and wrap only when asked', () => {
  assert.equal(nextIndex('ArrowDown', -1, 3), 0)
  assert.equal(nextIndex('ArrowUp', -1, 3), 2)
  assert.equal(nextIndex('ArrowDown', 2, 3), 2)
  assert.equal(nextIndex('ArrowDown', 2, 3, true), 0)
  assert.equal(nextIndex('ArrowUp', 0, 3, true), 2)
  assert.equal(nextIndex('End', 0, 3), 2)
  assert.equal(nextIndex('a', 0, 3), null)
  assert.equal(nextIndex('ArrowDown', -1, 0), null)
})

const tree: FileNode[] = [
  {
    name: 'chapters',
    path: 'chapters',
    type: 'dir',
    children: [
      { name: 'one.tex', path: 'chapters/one.tex', type: 'file' },
      { name: 'two.tex', path: 'chapters/two.tex', type: 'file' }
    ]
  },
  { name: 'empty', path: 'empty', type: 'dir', children: [] },
  { name: 'main.tex', path: 'main.tex', type: 'file' }
]

test('file tree keys follow the usual tree behaviour', () => {
  const closed = new Set<string>()
  const open = new Set(['chapters', 'empty'])
  const rowsClosed = visibleRows(tree, closed)
  const rows = visibleRows(tree, open)
  assert.deepEqual(rowsClosed.map((r) => r.node.path), ['chapters', 'empty', 'main.tex'])
  assert.deepEqual(rows.map((r) => r.depth), [0, 1, 1, 0, 0])

  assert.deepEqual(treeKey(rowsClosed, 'chapters', 'ArrowRight', closed), { type: 'toggle', path: 'chapters' })
  assert.deepEqual(treeKey(rows, 'chapters', 'ArrowRight', open), { type: 'focus', path: 'chapters/one.tex' })
  assert.equal(treeKey(rows, 'empty', 'ArrowRight', open), null)
  assert.deepEqual(treeKey(rows, 'chapters/two.tex', 'ArrowLeft', open), { type: 'focus', path: 'chapters' })
  assert.deepEqual(treeKey(rows, 'chapters', 'ArrowLeft', open), { type: 'toggle', path: 'chapters' })
  assert.equal(treeKey(rows, 'main.tex', 'ArrowLeft', open), null)
  assert.deepEqual(treeKey(rows, 'main.tex', 'Enter', open), { type: 'open', path: 'main.tex' })
  assert.deepEqual(treeKey(rows, 'chapters', 'Enter', open), { type: 'toggle', path: 'chapters' })
  assert.deepEqual(treeKey(rows, null, 'ArrowDown', open), { type: 'focus', path: 'chapters' })
  assert.deepEqual(treeKey(rows, 'chapters', 'm', open), { type: 'focus', path: 'main.tex' })
  assert.deepEqual(treeKey(rows, 'main.tex', 'O', open), { type: 'focus', path: 'chapters/one.tex' })
  assert.equal(treeKey(rows, 'main.tex', 'z', open), null)
})

test('panes keep a usable width, and toolbars give up their least needed controls first', () => {
  assert.equal(clampEditorShare(0.05, 1000), MIN_PANE / 1000)
  assert.equal(clampEditorShare(0.99, 1000), 1 - MIN_PANE / 1000)
  assert.equal(clampEditorShare(0.4, 1000), 0.4)
  assert.equal(clampEditorShare(0.9, 300), 0.5)
  const shown = (layout: object) => Object.values(layout).filter(Boolean).length
  for (const layout of [pdfToolbarLayout, editorToolbarLayout]) {
    let last = -1
    for (let w = MIN_PANE; w <= 900; w += 10) {
      const n = shown(layout(w))
      assert.ok(n >= last, `width ${w}`)
      last = n
    }
    assert.ok(Object.values(layout(900)).every(Boolean))
  }
})

/** Reads the colour tokens of both themes straight from the stylesheet. */
function themes(): Record<'light' | 'dark', Record<string, string>> {
  const css = readFileSync(new URL('../src/renderer/src/styles.css', import.meta.url), 'utf8')
  const tokens = (selector: string) => {
    const start = css.indexOf(`${selector} {`)
    return Object.fromEntries([...css.slice(start, css.indexOf('\n}', start)).matchAll(/--([\w-]+): (#[0-9a-f]{6});/g)].map((m) => [m[1], m[2]]))
  }
  const light = tokens(':root')
  return { light, dark: { ...light, ...tokens(":root[data-theme='dark']") } }
}

function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl
  }
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

test('text colours stay readable in both themes (WCAG AA)', () => {
  for (const [name, t] of Object.entries(themes())) {
    const check = (fg: string, bg: string) => {
      const ratio = contrast(t[fg] ?? fg, t[bg] ?? bg)
      assert.ok(ratio >= 4.5, `${name}: ${fg} on ${bg} is only ${ratio.toFixed(2)}`)
    }
    for (const fg of ['text', 'text-muted', 'text-faint', 'accent-text', 'warning', 'error', 'info']) for (const bg of ['bg', 'bg-subtle']) check(fg, bg)
    for (const bg of ['accent-solid', 'accent-solid-hover', 'accent-solid-busy', 'error-solid']) check('#ffffff', bg)
    check('warning-badge-text', 'warning')
    check('chrome-muted', 'chrome')
  }
})
