import type { ProjectOutlineItem } from './types.ts'

export type QuickOpenItem =
  | { kind: 'file'; path: string; label: string; detail: string }
  | { kind: 'section'; file: string; line: number; level: number; label: string; detail: string }

/** Returns a non-negative fuzzy match score, or -1 if `needle` does not match `haystack`. */
export function fuzzyScore(needle: string, haystack: string): number {
  if (!needle) return 1
  const n = needle.toLowerCase()
  const h = haystack.toLowerCase()
  const exactIdx = h.indexOf(n)
  if (exactIdx !== -1) {
    // Prefer basename / start-of-word matches.
    const boundary = exactIdx === 0 || h[exactIdx - 1] === '/' || h[exactIdx - 1] === ' '
    return (boundary ? 200 : 120) - exactIdx
  }
  let ni = 0
  let score = 0
  let prev = -2
  for (let hi = 0; hi < h.length && ni < n.length; hi++) {
    if (h[hi] === n[ni]) {
      score += hi === prev + 1 ? 8 : 2
      if (hi === 0 || h[hi - 1] === '/' || h[hi - 1] === ' ') score += 6
      prev = hi
      ni++
    }
  }
  return ni === n.length ? score : -1
}

/** Filters and ranks files and thesis sections for Quick Open (`⌘P`). */
export function filterQuickOpenItems(
  files: readonly string[],
  outline: readonly ProjectOutlineItem[],
  query: string,
  limit = 40
): QuickOpenItem[] {
  const trimmed = query.trim()
  const sectionsOnly = trimmed.startsWith('@')
  const needle = sectionsOnly ? trimmed.slice(1).trim() : trimmed

  const scored: { item: QuickOpenItem; score: number }[] = []

  if (!sectionsOnly) {
    for (const path of files) {
      const name = path.split('/').pop() ?? path
      const ns = fuzzyScore(needle, name)
      const ps = fuzzyScore(needle, path)
      const s = Math.max(ns >= 0 ? ns + 20 : -1, ps)
      if (s >= 0) {
        scored.push({
          item: { kind: 'file', path, label: name, detail: path },
          score: s
        })
      }
    }
  }

  for (const sec of outline) {
    const s = fuzzyScore(needle, sec.title)
    if (s >= 0) {
      scored.push({
        item: { kind: 'section', file: sec.file, line: sec.line, level: sec.level, label: sec.title, detail: `${sec.file}:${sec.line}` },
        score: sectionsOnly ? s + 50 : s
      })
    }
  }

  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map((x) => x.item)
}
