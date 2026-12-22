/** A piece of text as pdf.js reports it; `hasEOL` marks the end of a printed line. */
export interface TextRun {
  str: string
  hasEOL?: boolean
}

/** Searchable text of a page, with the place of every character in the joined text of its runs. */
export interface TextIndex {
  text: string
  /** Start and end (exclusive) of the source of each character of `text`. */
  from: number[]
  to: number[]
}

export interface TextMatch {
  from: number
  to: number
}

/** Accents that TeX's old font encoding (OT1) prints as a separate character before the letter. */
const SPACING_ACCENT: Record<string, string> = {
  '¨': '\u0308', '´': '\u0301', 'ˆ': '\u0302', '˜': '\u0303', 'ˇ': '\u030c', '˘': '\u0306', '¯': '\u0304', '˙': '\u0307',
  '˚': '\u030a', '˝': '\u030b', '¸': '\u0327', '˛': '\u0328', '`': '\u0300'
}
const SAME: Record<string, string> = {
  '‘': "'", '’': "'", '‚': "'", '“': '"', '”': '"', '„': '"', '‐': '-', '‑': '-', '\u00ad': ''
}
const LETTER = /\p{L}/u
const MARK = /\p{M}/u

/**
 * Normalizes text the way people search: ignoring case, line breaks, hyphens inside words
 * (including those at the end of a line), curly quotes, ligatures and how accents are stored.
 * The query goes through the same function, so both sides always agree.
 */
export function indexText(runs: readonly TextRun[]): TextIndex {
  const chars: string[] = []
  const from: number[] = []
  const to: number[] = []
  const push = (c: string, start: number, end: number) => {
    chars.push(c)
    from.push(start)
    to.push(end)
  }
  const pop = () => {
    chars.pop()
    from.pop()
    to.pop()
  }
  /** Moves a hyphen between two letters out of the way: "Hochschul-/verwaltung" → "hochschulverwaltung". */
  const dropHyphen = () => {
    const n = chars.length
    if (n > 1 && chars[n - 1] === '-' && LETTER.test(chars[n - 2])) pop()
  }

  let offset = 0
  /** An accent waiting for its letter, and where it starts. */
  let accent: { mark: string; char: string; start: number } | undefined
  let lineBreak = false
  const flushAccent = () => {
    if (accent) push(accent.char, accent.start, accent.start + accent.char.length)
    accent = undefined
  }
  const space = (start: number, end: number) => {
    if (chars.length && chars[chars.length - 1] !== ' ') push(' ', start, end)
  }

  for (const run of runs) {
    let at = offset
    for (const raw of run.str) {
      const start = at
      at += raw.length
      // Plain letters are nearly everything; skip the Unicode rules for them.
      if (!accent && !lineBreak && /^[a-zA-Z0-9.,]$/.test(raw) && chars[chars.length - 1] !== '-') {
        push(raw.toLowerCase(), start, at)
        continue
      }
      if (/\s/.test(raw)) {
        flushAccent()
        if (!lineBreak) space(start, at)
        continue
      }
      if (MARK.test(raw) && chars.length) {
        // A combining accent after its letter.
        const composed = (chars[chars.length - 1] + raw).normalize('NFC')
        if (composed.length === 1) {
          chars[chars.length - 1] = composed
          to[to.length - 1] = at
          continue
        }
      }
      if (raw in SPACING_ACCENT) {
        flushAccent()
        endLine(start)
        accent = { mark: SPACING_ACCENT[raw], char: raw, start }
        continue
      }
      const c = SAME[raw] ?? raw
      if (c === '') continue
      let begin = start
      let text = c
      if (accent) {
        const composed = ((c === 'ı' ? 'i' : c) + accent.mark).normalize('NFC')
        if (composed.length === 1) {
          begin = accent.start
          text = composed
          accent = undefined
        } else {
          flushAccent()
        }
      }
      endLine(begin)
      if (LETTER.test(text)) dropHyphen()
      const plain = text.normalize('NFKC').toLowerCase()
      // One entry per UTF-16 unit, so positions in `text` and in the arrays agree.
      for (let i = 0; i < plain.length; i++) push(plain[i], begin, at)
    }
    offset = at
    if (run.hasEOL) lineBreak = true
  }
  flushAccent()
  return { text: chars.join(''), from, to }

  /** Turns a line break into a space, except after a hyphen, where the word goes on. */
  function endLine(next: number): void {
    if (!lineBreak) return
    lineBreak = false
    const n = chars.length
    const hyphenated = n > 1 && chars[n - 1] === '-' && chars[n - 2] !== ' '
    if (!hyphenated) space(next, next)
  }
}

/** The form of a search text to pass to `findMatches`. */
export function normalizeQuery(query: string): string {
  // A hyphen at the end is a word still being typed.
  return indexText([{ str: query }]).text.trim().replace(/(\p{L})-$/u, '$1')
}

/** Start positions of all matches in a normalized text. */
export function findMatches(text: string, needle: string): number[] {
  const out: number[] = []
  if (!needle) return out
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) out.push(at)
  return out
}

/** The matches as ranges of the joined text of the runs. */
export function matchRanges(index: TextIndex, needle: string): TextMatch[] {
  return findMatches(index.text, needle).map((at) => ({ from: index.from[at], to: index.to[at + needle.length - 1] }))
}
