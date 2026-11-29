/**
 * Decodes LaTeX accent/diacritic escapes (`\"a`, `\"{o}`, `{\'e}`, `\c{c}`, `\ss`, etc.)
 * into clean Unicode characters for both the Visual Editor and spell checking.
 */

const ACCENT_MAP: Record<string, Record<string, string>> = {
  '"': { a: 'ä', e: 'ë', i: 'ï', o: 'ö', u: 'ü', y: 'ÿ', s: 'ß', A: 'Ä', E: 'Ë', I: 'Ï', O: 'Ö', U: 'Ü', Y: 'Ÿ' },
  "'": {
    a: 'á', e: 'é', i: 'í', o: 'ó', u: 'ú', y: 'ý', c: 'ć', n: 'ń', s: 'ś', z: 'ź',
    A: 'Á', E: 'É', I: 'Í', O: 'Ó', U: 'Ú', Y: 'Ý', C: 'Ć', N: 'Ń', S: 'Ś', Z: 'Ź'
  },
  '`': { a: 'à', e: 'è', i: 'ì', o: 'ò', u: 'ù', A: 'À', E: 'È', I: 'Ì', O: 'Ò', U: 'Ù' },
  '^': { a: 'â', e: 'ê', i: 'î', o: 'ô', u: 'û', c: 'ĉ', g: 'ĝ', h: 'ĥ', j: 'ĵ', s: 'ŝ', w: 'ŵ', y: 'ŷ', A: 'Â', E: 'Ê', I: 'Î', O: 'Ô', U: 'Û' },
  '~': { a: 'ã', n: 'ñ', o: 'õ', i: 'ĩ', u: 'ũ', A: 'Ã', N: 'Ñ', O: 'Õ' },
  '=': { a: 'ā', e: 'ē', i: 'ī', o: 'ō', u: 'ū', A: 'Ā', E: 'Ē', I: 'Ī', O: 'Ō', U: 'Ū' },
  '.': { c: 'ċ', e: 'ė', g: 'ġ', z: 'ż', I: 'İ', C: 'Ċ', E: 'Ė', G: 'Ġ', Z: 'Ż' },
  u: { a: 'ă', e: 'ĕ', g: 'ğ', i: 'ĭ', o: 'ŏ', u: 'ŭ', A: 'Ă', E: 'Ĕ', G: 'Ğ', I: 'Ĭ', O: 'Ŏ', U: 'Ŭ' },
  v: {
    c: 'č', d: 'ď', e: 'ě', n: 'ň', r: 'ř', s: 'š', t: 'ť', z: 'ž',
    C: 'Č', D: 'Ď', E: 'Ě', N: 'Ň', R: 'Ř', S: 'Š', T: 'Ť', Z: 'Ž'
  },
  H: { o: 'ő', u: 'ű', O: 'Ő', U: 'Ű' },
  c: { c: 'ç', s: 'ş', t: 'ţ', C: 'Ç', S: 'Ş', T: 'Ţ' },
  r: { a: 'å', u: 'ů', A: 'Å', U: 'Ů' },
  k: { a: 'ą', e: 'ę', A: 'Ą', E: 'Ę' }
}

const COMBINING: Record<string, string> = {
  '"': '\u0308',
  "'": '\u0301',
  '`': '\u0300',
  '^': '\u0302',
  '~': '\u0303',
  '=': '\u0304',
  '.': '\u0307',
  u: '\u0306',
  v: '\u030c',
  H: '\u030b',
  c: '\u0327',
  r: '\u030a',
  k: '\u0328'
}

const PUNCT_ACCENTS = new Set(['"', "'", '`', '^', '~', '=', '.'])
const LETTER_ACCENTS = new Set(['u', 'v', 'H', 'c', 'r', 'k'])

const SPECIAL_LETTERS: Record<string, string> = {
  ss: 'ß',
  o: 'ø',
  O: 'Ø',
  aa: 'å',
  AA: 'Å',
  ae: 'æ',
  AE: 'Æ',
  oe: 'œ',
  OE: 'Œ',
  l: 'ł',
  L: 'Ł',
  i: 'ı'
}

function combineAccent(cmd: string, base: string): string {
  const mapped = ACCENT_MAP[cmd]?.[base]
  if (mapped) return mapped
  const comb = COMBINING[cmd]
  return comb ? (base + comb).normalize('NFC') : base
}

/**
 * Matches a LaTeX accent escape starting at `pos` (where `text[pos] === '\\'`),
 * such as `\"a`, `\"{a}`, `\'{\i}`, `\c{c}`, `\v s`, or `\ss{}`.
 */
export function matchLatexAccent(text: string, pos: number): { text: string; end: number } | null {
  if (text[pos] !== '\\') return null
  const next = text[pos + 1]
  if (!next) return null

  if (PUNCT_ACCENTS.has(next)) {
    let j = pos + 2
    // Braced argument: \"{a} or \"{\i}
    if (text[j] === '{') {
      const m = /^\{(?:\\([ij])|([A-Za-z]))\}/.exec(text.slice(j, j + 8))
      if (m) return { text: combineAccent(next, m[1] ?? m[2]), end: j + m[0].length }
      return null
    }
    // Optional space then bare letter or \i: \"a, \'e
    if (text[j] === ' ' && /[A-Za-z]/.test(text[j + 1] ?? '')) j++
    if (text[j] === '\\' && (text[j + 1] === 'i' || text[j + 1] === 'j') && !/[A-Za-z]/.test(text[j + 2] ?? '')) {
      return { text: combineAccent(next, text[j + 1]), end: j + 2 }
    }
    if (/[A-Za-z]/.test(text[j] ?? '')) {
      return { text: combineAccent(next, text[j]), end: j + 1 }
    }
    return null
  }

  if (LETTER_ACCENTS.has(next)) {
    const after = pos + 2
    const chAfter = text[after]
    if (chAfter === '{') {
      const m = /^\{(?:\\([ij])|([A-Za-z]))\}/.exec(text.slice(after, after + 8))
      if (m) return { text: combineAccent(next, m[1] ?? m[2]), end: after + m[0].length }
      return null
    }
    if (chAfter === ' ') {
      const m = /^ +([A-Za-z])(?![A-Za-z])/.exec(text.slice(after, after + 6))
      if (m) return { text: combineAccent(next, m[1]), end: after + m[0].length }
    }
    return null
  }

  return null
}

/** Matches a braced accent group starting at `{`, e.g. `{\"a}` or `{\c{c}}` or `{\ss}`. */
export function matchBracedLatexAccent(text: string, pos: number): { text: string; end: number } | null {
  if (text[pos] !== '{' || text[pos + 1] !== '\\') return null
  const acc = matchLatexAccent(text, pos + 1)
  if (acc && text[acc.end] === '}') {
    return { text: acc.text, end: acc.end + 1 }
  }
  const sp = /^\\([A-Za-z]+)(?:\{\})?\}/.exec(text.slice(pos + 1, pos + 10))
  if (sp && sp[1] in SPECIAL_LETTERS) {
    return { text: SPECIAL_LETTERS[sp[1]], end: pos + 1 + sp[0].length }
  }
  return null
}

/** Matches a special letter macro at `pos` (where `text[pos] === '\\'`), e.g. `\ss{}` or `\oe`. */
export function matchLatexSpecialLetter(text: string, pos: number): { text: string; end: number } | null {
  if (text[pos] !== '\\') return null
  const m = /^\\([A-Za-z]+)(?![A-Za-z])/.exec(text.slice(pos, pos + 8))
  if (!m || !(m[1] in SPECIAL_LETTERS)) return null
  let end = pos + m[0].length
  if (text.startsWith('{}', end)) end += 2
  return { text: SPECIAL_LETTERS[m[1]], end }
}

/** Replaces all LaTeX accent escapes in a string with their Unicode equivalents. */
export function decodeLatexAccents(input: string): string {
  let out = ''
  let i = 0
  const n = input.length
  while (i < n) {
    if (input[i] === '{') {
      const b = matchBracedLatexAccent(input, i)
      if (b) {
        out += b.text
        i = b.end
        continue
      }
    }
    if (input[i] === '\\') {
      const a = matchLatexAccent(input, i)
      if (a) {
        out += a.text
        i = a.end
        continue
      }
      const sp = matchLatexSpecialLetter(input, i)
      if (sp) {
        out += sp.text
        i = sp.end
        continue
      }
    }
    out += input[i++]
  }
  return out
}
