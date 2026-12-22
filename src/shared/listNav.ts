import type { FileNode } from './types.ts'

/** Where an arrow, Home or End key leads in a list, or null when the key does not move. */
export function nextIndex(key: string, current: number, count: number, wrap = false): number | null {
  if (count === 0) return null
  switch (key) {
    case 'ArrowDown':
    case 'ArrowRight':
      if (current < 0) return 0
      return current + 1 < count ? current + 1 : wrap ? 0 : current
    case 'ArrowUp':
    case 'ArrowLeft':
      if (current < 0) return count - 1
      return current > 0 ? current - 1 : wrap ? count - 1 : current
    case 'Home':
      return 0
    case 'End':
      return count - 1
    default:
      return null
  }
}

export interface TreeRow {
  node: FileNode
  depth: number
}

/** The rows a file tree shows, top to bottom, with only the expanded folders opened. */
export function visibleRows(nodes: readonly FileNode[], expanded: ReadonlySet<string>, depth = 0): TreeRow[] {
  return nodes.flatMap((node) => [
    { node, depth },
    ...(node.type === 'dir' && expanded.has(node.path) ? visibleRows(node.children ?? [], expanded, depth + 1) : [])
  ])
}

export type TreeAction = { type: 'focus' | 'toggle' | 'open'; path: string }

/** What a key does in the file tree, following the usual tree keys (→ opens a folder, ← closes it or goes up). */
export function treeKey(rows: readonly TreeRow[], currentPath: string | null, key: string, expanded: ReadonlySet<string>): TreeAction | null {
  const index = rows.findIndex((r) => r.node.path === currentPath)
  const row = rows[index]
  const focus = (i: number): TreeAction => ({ type: 'focus', path: rows[i].node.path })
  if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
    const next = nextIndex(key, index, rows.length)
    return next === null ? null : focus(next)
  }
  if (!row) return null
  const isDir = row.node.type === 'dir'
  const open = isDir && expanded.has(row.node.path)
  if (key === 'Enter' || key === ' ') return { type: isDir ? 'toggle' : 'open', path: row.node.path }
  if (key === 'ArrowRight') {
    if (!isDir) return null
    if (!open) return { type: 'toggle', path: row.node.path }
    return rows[index + 1]?.depth > row.depth ? focus(index + 1) : null
  }
  if (key === 'ArrowLeft') {
    if (open) return { type: 'toggle', path: row.node.path }
    for (let i = index - 1; i >= 0; i--) if (rows[i].depth < row.depth) return focus(i)
    return null
  }
  // A letter jumps to the next name that starts with it.
  if (key.length === 1 && /\S/.test(key)) {
    for (let step = 1; step <= rows.length; step++) {
      const i = (index + step) % rows.length
      if (rows[i].node.name.toLowerCase().startsWith(key.toLowerCase())) return focus(i)
    }
  }
  return null
}
