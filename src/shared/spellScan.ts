import { matchBracedLatexAccent, matchLatexAccent, matchLatexSpecialLetter } from './latexAccents.ts'

/** Commands whose arguments are identifiers, paths or code rather than prose. */
const SKIP_ALL_ARGS = new Set([
  'label', 'ref', 'eqref', 'pageref', 'autoref', 'cref', 'Cref', 'nameref', 'vref',
  'cite', 'citep', 'citet', 'citeauthor', 'citeyear', 'textcite', 'parencite', 'autocite', 'footcite', 'nocite', 'fullcite',
  'usepackage', 'RequirePackage', 'documentclass', 'begin', 'end', 'input', 'include', 'includeonly', 'subfile',
  'includegraphics', 'includepdf', 'url', 'bibliography', 'bibliographystyle', 'addbibresource', 'graphicspath',
  'newcommand', 'renewcommand', 'providecommand', 'newenvironment', 'renewenvironment', 'DeclareMathOperator',
  'setlength', 'addtolength', 'setcounter', 'addtocounter', 'usetheme', 'usecolortheme', 'usefonttheme', 'hypersetup',
  'definecolor', 'pagestyle', 'thispagestyle', 'vspace', 'hspace', 'lstinputlisting', 'inputminted', 'mintinline',
  'setmainfont', 'setsansfont', 'setmonofont', 'newtheorem', 'theoremstyle', 'numberwithin', 'geometry', 'tikz',
  'lstset', 'pgfplotsset', 'tikzset', 'color', 'pagenumbering', 'bibitem', 'verb'
])
/** Commands where only the first argument is not prose, e.g. \href{url}{text}. */
const SKIP_FIRST_ARG = new Set(['href', 'textcolor', 'colorbox', 'hyperref', 'resizebox', 'scalebox', 'rotatebox'])

const NON_PROSE_ENVS = 'equation|align|alignat|flalign|gather|multline|eqnarray|math|displaymath|split|tikzpicture|verbatim|Verbatim|lstlisting|minted|comment|filecontents'

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) backslashes++
  return backslashes % 2 === 1
}

function isCommentedAt(text: string, index: number): boolean {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1
  for (let i = lineStart; i < index; i++) {
    if (text[i] === '\\') {
      i++
      continue
    }
    if (text[i] === '%') return true
  }
  return false
}

function insideAny(ranges: [number, number][], pos: number): boolean {
  for (const [a, b] of ranges) {
    if (pos >= a && pos < b) return true
  }
  return false
}

/** Ranges of the document holding math or code that spans lines; spell checking skips them. */
export function blockExclusions(text: string): [number, number][] {
  const out: [number, number][] = []
  const env = new RegExp(`\\\\begin\\{(${NON_PROSE_ENVS})(\\*?)\\}`, 'g')
  let m: RegExpExecArray | null
  while ((m = env.exec(text))) {
    if (isCommentedAt(text, m.index) || isEscaped(text, m.index)) continue
    const token = `\\end{${m[1]}${m[2]}}`
    let searchFrom = env.lastIndex
    let end = -1
    while (searchFrom < text.length) {
      const idx = text.indexOf(token, searchFrom)
      if (idx === -1) break
      if (!isCommentedAt(text, idx) && !isEscaped(text, idx)) {
        end = idx
        break
      }
      searchFrom = idx + token.length
    }
    const to = end === -1 ? text.length : end + token.length
    out.push([m.index, to])
    env.lastIndex = to
  }

  // Display math: \[ ... \] and $$ ... $$ may span lines.
  const display = /\\\[([\s\S]*?)\\\]|\$\$([\s\S]*?)\$\$/g
  while ((m = display.exec(text))) {
    if (isCommentedAt(text, m.index) || isEscaped(text, m.index) || insideAny(out, m.index)) continue
    out.push([m.index, m.index + m[0].length])
  }

  out.sort((a, b) => a[0] - b[0])

  // Multi-line inline math: $ ... $ spanning lines (bounded by blank lines so unclosed $ stays local).
  const n = text.length
  let i = 0
  let rangeIdx = 0
  while (i < n) {
    while (rangeIdx < out.length && out[rangeIdx][1] <= i) rangeIdx++
    if (rangeIdx < out.length && i >= out[rangeIdx][0] && i < out[rangeIdx][1]) {
      i = out[rangeIdx][1]
      continue
    }
    const c = text[i]
    if (c === '%') {
      const nl = text.indexOf('\n', i)
      i = nl === -1 ? n : nl + 1
      continue
    }
    if (c === '\\') {
      // Skip \verb*?<delim>...<delim>
      const verb = /^verb\*?/.exec(text.slice(i + 1))
      if (verb) {
        const delimPos = i + 1 + verb[0].length
        if (delimPos < n && text[delimPos] !== '\n') {
          const delim = text[delimPos]
          const close = text.indexOf(delim, delimPos + 1)
          const nl = text.indexOf('\n', delimPos + 1)
          i = close !== -1 && (nl === -1 || close < nl) ? close + 1 : nl === -1 ? n : nl + 1
          continue
        }
      }
      i += 2
      continue
    }
    if (c === '$' && text[i + 1] !== '$') {
      const start = i
      let j = i + 1
      let hasNewline = false
      let closed = -1
      while (j < n) {
        const ch = text[j]
        if (ch === '%') {
          const nl = text.indexOf('\n', j)
          if (nl === -1) break
          hasNewline = true
          j = nl + 1
          // Stop on blank line
          if (/^[ \t]*\r?\n/.test(text.slice(j))) break
          continue
        }
        if (ch === '\\') {
          j += 2
          continue
        }
        if (ch === '\n') {
          hasNewline = true
          j++
          if (/^[ \t]*\r?\n/.test(text.slice(j))) break
          continue
        }
        if (ch === '$') {
          if (text[j + 1] === '$') break
          closed = j + 1
          break
        }
        j++
      }
      if (closed !== -1) {
        if (hasNewline) out.push([start, closed])
        i = closed
        continue
      }
    }
    i++
  }

  return out.sort((a, b) => a[0] - b[0])
}

function skipGroup(s: string, i: number, open: string, close: string): number {
  let depth = 0
  for (let k = i; k < s.length; k++) {
    if (s[k] === '\\') {
      k++
      continue
    }
    if (s[k] === open) depth++
    else if (s[k] === close && --depth === 0) return k + 1
  }
  return s.length
}

const WORD_CHUNK = /[\p{L}\p{M}'’]+/uy
const STARTS_LETTER = /[\p{L}]/u

export interface ProseWordToken {
  from: number
  to: number
  /** Decoded Unicode word (e.g. `Spezialit\"aten` → `Spezialitäten`). */
  word: string
}

/**
 * Finds prose words on one line of LaTeX with decoded Unicode forms (handling
 * LaTeX accent escapes like `Spezialit\"aten` as a single word `"Spezialitäten"`).
 */
export function proseWordTokens(line: string): ProseWordToken[] {
  const tokens: ProseWordToken[] = []
  const n = line.length
  let i = 0

  const matchAccentPiece = (pos: number): { text: string; end: number } | null => {
    if (line[pos] === '\\') return matchLatexAccent(line, pos) ?? matchLatexSpecialLetter(line, pos)
    if (line[pos] === '{') return matchBracedLatexAccent(line, pos)
    return null
  }

  while (i < n) {
    const c = line[i]
    if (c === '%') break

    // Try reading a prose word (which may start with a Unicode letter or a LaTeX accent escape).
    const firstAccent = matchAccentPiece(i)
    if (firstAccent || STARTS_LETTER.test(c)) {
      const start = i
      let decoded = ''
      while (i < n) {
        const acc = matchAccentPiece(i)
        if (acc) {
          decoded += acc.text
          i = acc.end
          continue
        }
        WORD_CHUNK.lastIndex = i
        const m = WORD_CHUNK.exec(line)
        if (m) {
          decoded += m[0]
          i += m[0].length
          continue
        }
        break
      }
      // Trim trailing apostrophes from both decoded word and source range.
      let end = i
      while (decoded.length > 0 && (decoded.endsWith("'") || decoded.endsWith('’'))) {
        decoded = decoded.slice(0, -1)
        end--
      }
      if (decoded.length > 1) tokens.push({ from: start, to: end, word: decoded })
      continue
    }

    if (c === '\\') {
      const name = /^[a-zA-Z@]+\*?/.exec(line.slice(i + 1))?.[0]
      if (!name) {
        const next = line[i + 1]
        if (next === '(') i = indexAfter(line, '\\)', i + 2)
        else if (next === '[') i = indexAfter(line, '\\]', i + 2)
        else i += 2
        continue
      }
      i += 1 + name.length
      const base = name.replace(/\*$/, '')
      if (base === 'verb') {
        if (i < n) {
          const delim = line[i]
          i = indexAfter(line, delim, i + 1)
        }
        continue
      }
      if (base === 'lstinline') {
        while (line[i] === ' ') i++
        if (line[i] === '[') i = skipGroup(line, i, '[', ']')
        while (line[i] === ' ') i++
        if (i < n) {
          i = line[i] === '{' ? skipGroup(line, i, '{', '}') : indexAfter(line, line[i], i + 1)
        }
        continue
      }
      const skipAll = SKIP_ALL_ARGS.has(base)
      let first = true
      // Options in [...] are never prose; skip argument groups depending on the command.
      for (;;) {
        while (line[i] === ' ') i++
        if (line[i] === '[') i = skipGroup(line, i, '[', ']')
        else if (line[i] === '{' && (skipAll || (first && SKIP_FIRST_ARG.has(base)))) {
          i = skipGroup(line, i, '{', '}')
          first = false
        } else break
      }
      continue
    }
    if (c === '$') {
      if (line[i + 1] === '$') {
        i = indexAfter(line, '$$', i + 2)
      } else {
        let j = i + 1
        while (j < n) {
          if (line[j] === '\\') {
            j += 2
            continue
          }
          if (line[j] === '$') {
            j++
            break
          }
          j++
        }
        i = j
      }
      continue
    }
    i++
  }
  return tokens
}

/**
 * Finds prose words on one line of LaTeX: skips commands, their identifier
 * arguments, inline math, \verb|...| and comments. Returns [start, end) offsets in the line.
 */
export function proseWords(line: string): [number, number][] {
  return proseWordTokens(line).map((t) => [t.from, t.to])
}

/** Fast live prose word count for a LaTeX buffer or selection. */
export function countProseWords(text: string): number {
  if (!text) return 0
  const beginMatch = /\\begin\s*\{document\}/.exec(text)
  const bodyOffset = beginMatch ? beginMatch.index + beginMatch[0].length : 0
  const body = bodyOffset > 0 ? text.slice(bodyOffset) : text
  const exclusions = blockExclusions(body)
  let exIdx = 0
  let count = 0
  let pos = 0
  const lines = body.split('\n')
  for (const line of lines) {
    for (const [s] of proseWords(line)) {
      const abs = pos + s
      while (exIdx < exclusions.length && exclusions[exIdx][1] <= abs) exIdx++
      if (exIdx < exclusions.length && abs >= exclusions[exIdx][0] && abs < exclusions[exIdx][1]) continue
      count++
    }
    pos += line.length + 1
  }
  return count
}

function indexAfter(s: string, token: string, from: number): number {
  const k = s.indexOf(token, from)
  return k === -1 ? s.length : k + token.length
}
