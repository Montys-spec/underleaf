import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findMatches, indexText, matchRanges, normalizeQuery, type TextRun } from '../src/shared/pdfSearch.ts'

const line = (str: string): TextRun => ({ str, hasEOL: true })
const run = (str: string): TextRun => ({ str })
/** What a search for `query` highlights, as it is written in the PDF. */
const found = (runs: TextRun[], query: string) => {
  const joined = runs.map((r) => r.str).join('')
  return matchRanges(indexText(runs), normalizeQuery(query)).map((m) => joined.slice(m.from, m.to))
}

// The text pdf.js reports for a real page set with TeX's default fonts.
const OT1 = [
  run('Die Universit¨'), run('at Z¨'), run('urich office fließt caf´'), line('e. Donaudampfschiff.'),
  run('Die'), run(' '), line('Verantwortung'), run('der'), run(' '), line('Hochschulver-'), line('waltung ist gross.'), run('1')
]

test('finds words with accents that are stored in front of their letter', () => {
  assert.deepEqual(found(OT1, 'Universität'), ['Universit¨at'])
  assert.deepEqual(found(OT1, 'zürich'), ['Z¨urich'])
  assert.deepEqual(found(OT1, 'café'), ['caf´e'])
  assert.deepEqual(found(OT1, 'cafe\u0301'), ['caf´e'])
  assert.deepEqual(found([run('na¨ıve `a la carte')], 'naïve à la'), ['na¨ıve `a la'])
  assert.deepEqual(found([run('u\u0308ber')], 'über'), ['u\u0308ber'])
})

test('finds phrases across a line break, and only with their space', () => {
  const runs = [line('Sed lacinia'), line('nulla vitae enim.')]
  assert.deepEqual(found(runs, 'lacinia nulla'), ['lacinianulla'])
  assert.deepEqual(found(runs, 'lacinianulla'), [])
  assert.deepEqual(found([line('Sed lacinia '), line(' nulla')], 'lacinia  nulla'), ['lacinia  nulla'])
})

test('finds hyphenated words whole, with and without the hyphen', () => {
  assert.deepEqual(found(OT1, 'Hochschulverwaltung'), ['Hochschulver-waltung'])
  const compound = [line('a well-'), line('known fact, well-known')]
  assert.equal(found(compound, 'well-known').length, 2)
  assert.equal(found(compound, 'well-').length, 2)
  assert.deepEqual(found([line('pages 10-'), line('20 and - '), line('more')], '10-20'), ['10-20'])
  assert.deepEqual(found([line('this -'), line('that')], 'this - that'), ['this -that'])
})

test('treats ligatures, quotes and case alike and keeps accents apart', () => {
  assert.deepEqual(found([run('o\ufb03ce')], 'OFFICE'), ['o\ufb03ce'])
  assert.deepEqual(found([run('don’t „so“')], 'don\'t "so"'), ['don’t „so“'])
  assert.deepEqual(found([run('schön')], 'schon'), [])
})

test('counts and maps every match, and ignores empty queries', () => {
  const index = indexText([run('aa aa'), run('a')])
  assert.equal(index.text.length, index.from.length)
  assert.deepEqual(matchRanges(index, 'aa'), [{ from: 0, to: 2 }, { from: 3, to: 5 }])
  assert.deepEqual(found([run('😀 𝑥 ab')], 'x ab'), ['𝑥 ab'])
  assert.deepEqual(findMatches('abc', ''), [])
  assert.equal(normalizeQuery('  \u00ad '), '')
})
