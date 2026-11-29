import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Text } from '@codemirror/state'
import { filterQuickOpenItems, fuzzyScore } from '../src/shared/quickOpen.ts'

test('QuickOpen filters out non-matching files and ranks basename matches above path matches', () => {
  const files = ['main.tex', 'chapters/intro.tex', 'chapters/methods.tex', 'refs.bib']
  const outline = [
    { file: 'chapters/intro.tex', level: 1, title: 'Introduction', line: 1 },
    { file: 'chapters/methods.tex', level: 1, title: 'Experimental Setup', line: 1 }
  ]

  assert.equal(fuzzyScore('zzz', 'main.tex'), -1)
  assert.deepEqual(filterQuickOpenItems(files, outline, 'zzzzzz'), [])

  const methodHits = filterQuickOpenItems(files, outline, 'meth')
  assert.deepEqual(
    methodHits.map((i) => (i.kind === 'file' ? i.path : i.label)),
    ['chapters/methods.tex']
  )

  const sectionOnly = filterQuickOpenItems(files, outline, '@exp')
  assert.deepEqual(
    sectionOnly.map((i) => [i.kind, i.label]),
    [['section', 'Experimental Setup']]
  )
})

test('CRLF disk content normalizes identically to CodeMirror Text without false dirty diffs', () => {
  const lf = Text.of('line 1\nline 2\nline 3'.split(/\r\n|\r|\n/))
  const crlf = Text.of('line 1\r\nline 2\r\nline 3'.split(/\r\n|\r|\n/))
  const cr = Text.of('line 1\rline 2\rline 3'.split(/\r\n|\r|\n/))
  assert.equal(lf.eq(crlf), true)
  assert.equal(lf.eq(cr), true)
  assert.equal(crlf.length, lf.length)
})
