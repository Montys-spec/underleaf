import { memo, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { treeKey, visibleRows } from '@shared/listNav'
import type { FileNode } from '@shared/types'
import { ChevronIcon, FolderIcon, FolderOpenIcon, NewFileIcon, NewFolderIcon, StarIcon, UploadIcon, fileIconFor } from './icons'

const DRAG_TYPE = 'application/x-underleaf-path'

interface Props {
  tree: FileNode[]
  activePath: string | null
  mainFile: string
  dirty: Set<string>
  onOpen: (path: string) => void
  onContextMenu: (node: FileNode | null, x: number, y: number) => void
  onNewFile: (dir: string) => void
  onNewFolder: (dir: string) => void
  onUpload: (dir: string) => void
  onRename: (node: FileNode) => void
  onDelete: (node: FileNode) => void
  onMove: (from: string, toDir: string) => void
  onDropExternal: (toDir: string, files: File[]) => void
}

export function parentDir(p: string): string {
  const i = p.lastIndexOf('/')
  return i === -1 ? '' : p.slice(0, i)
}

export const FileTree = memo(function FileTree(props: Props) {
  const { tree, activePath } = props
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [selected, setSelected] = useState<FileNode | null>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const list = useRef<HTMLUListElement>(null)
  const rows = useMemo(() => visibleRows(tree, expanded), [tree, expanded])
  // Tab enters the tree at one row; the arrow keys move from there.
  const tabStop = rows.some((r) => r.node.path === selected?.path) ? selected!.path : rows[0]?.node.path

  useEffect(() => {
    if (!activePath) return
    setSelected({ name: activePath.split('/').pop()!, path: activePath, type: 'file' })
    // Reveal the active file by expanding its ancestors.
    setExpanded((prev) => {
      const next = new Set(prev)
      let dir = parentDir(activePath)
      while (dir) {
        next.add(dir)
        dir = parentDir(dir)
      }
      return next.size === prev.size ? prev : next
    })
  }, [activePath])

  const targetDir = selected ? (selected.type === 'dir' ? selected.path : parentDir(selected.path)) : ''

  const toggle = (path: string) =>
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })

  const onKeyDown = (e: KeyboardEvent, node: FileNode) => {
    e.stopPropagation()
    const row = e.currentTarget
    if (e.key === 'F2') {
      e.preventDefault()
      props.onRename(node)
    } else if (e.key === 'Backspace' && e.metaKey) {
      e.preventDefault()
      props.onDelete(node)
    } else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      e.preventDefault()
      const r = row.getBoundingClientRect()
      props.onContextMenu(node, r.left + 40, r.bottom)
    } else if (!e.metaKey && !e.ctrlKey && !e.altKey) {
      const action = treeKey(rows, node.path, e.key, expanded)
      if (!action) return
      e.preventDefault()
      if (action.type === 'toggle') toggle(action.path)
      else if (action.type === 'open') props.onOpen(action.path)
      else {
        setSelected(rows.find((r) => r.node.path === action.path)!.node)
        list.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(action.path)}"]`)?.focus()
      }
    }
  }

  const onDragOver = (e: DragEvent, dir: string) => {
    const internal = e.dataTransfer.types.includes(DRAG_TYPE)
    const external = e.dataTransfer.types.includes('Files')
    if (!internal && !external) return
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = internal ? 'move' : 'copy'
    setDropTarget(dir)
  }

  const onDrop = (e: DragEvent, dir: string) => {
    e.preventDefault()
    e.stopPropagation()
    setDropTarget(null)
    const from = e.dataTransfer.getData(DRAG_TYPE)
    if (from) {
      if (parentDir(from) !== dir && dir !== from && !dir.startsWith(from + '/')) props.onMove(from, dir)
    } else if (e.dataTransfer.files.length) {
      props.onDropExternal(dir, [...e.dataTransfer.files])
    }
  }

  const renderNodes = (nodes: FileNode[], depth: number) =>
    nodes.map((node) => {
      const isDir = node.type === 'dir'
      const open = expanded.has(node.path)
      const Icon = isDir ? (open ? FolderOpenIcon : FolderIcon) : fileIconFor(node.name)
      const classes = ['tree-row']
      if (selected?.path === node.path) classes.push('selected')
      if (isDir && dropTarget === node.path) classes.push('drop-target')
      return (
        <li key={node.path} role="none">
          <div
            role="treeitem"
            aria-level={depth + 1}
            aria-expanded={isDir ? open : undefined}
            aria-selected={selected?.path === node.path}
            tabIndex={node.path === tabStop ? 0 : -1}
            data-path={node.path}
            onKeyDown={(e) => onKeyDown(e, node)}
            className={classes.join(' ')}
            style={{ paddingLeft: 8 + depth * 14 }}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData(DRAG_TYPE, node.path)
              e.dataTransfer.effectAllowed = 'move'
            }}
            onDragOver={isDir ? (e) => onDragOver(e, node.path) : undefined}
            onDragLeave={isDir ? () => setDropTarget(null) : undefined}
            onDrop={isDir ? (e) => onDrop(e, node.path) : undefined}
            onClick={() => {
              setSelected(node)
              if (isDir) toggle(node.path)
              else props.onOpen(node.path)
            }}
            onContextMenu={(e: MouseEvent) => {
              e.preventDefault()
              e.stopPropagation()
              setSelected(node)
              props.onContextMenu(node, e.clientX, e.clientY)
            }}
            title={node.path}
          >
            <span className={`tree-chevron${isDir ? '' : ' hidden'}${open ? ' open' : ''}`}>
              <ChevronIcon size={12} />
            </span>
            <Icon size={15} className="tree-icon" />
            <span className="tree-name">{node.name}</span>
            {node.path === props.mainFile && (
              <span className="tree-main" title="Main document">
                <StarIcon size={11} />
              </span>
            )}
            {props.dirty.has(node.path) && <span className="tree-dirty" title="Unsaved changes" />}
          </div>
          {isDir && open && node.children && node.children.length > 0 && <ul role="group">{renderNodes(node.children, depth + 1)}</ul>}
        </li>
      )
    })

  return (
    <div className="file-tree">
      <div className="pane-header">
        <span className="pane-title">Files</span>
        <div className="pane-actions">
          <button className="icon-btn" title="New file (⌘N)" onClick={() => props.onNewFile(targetDir)}>
            <NewFileIcon />
          </button>
          <button className="icon-btn" title="New folder" onClick={() => props.onNewFolder(targetDir)}>
            <NewFolderIcon />
          </button>
          <button className="icon-btn" title="Add files from your Mac" onClick={() => props.onUpload(targetDir)}>
            <UploadIcon />
          </button>
        </div>
      </div>
      <div
        className={`tree-scroll${dropTarget === '' ? ' drop-target' : ''}`}
        onDragOver={(e) => onDragOver(e, '')}
        onDragLeave={(e) => e.currentTarget === e.target && setDropTarget(null)}
        onDrop={(e) => onDrop(e, '')}
        onClick={(e) => e.target === e.currentTarget && setSelected(null)}
        onContextMenu={(e) => {
          if (e.target !== e.currentTarget) return
          e.preventDefault()
          setSelected(null)
          props.onContextMenu(null, e.clientX, e.clientY)
        }}
      >
        <ul ref={list} className="tree-root" role="tree" aria-label="Project files">{renderNodes(tree, 0)}</ul>
        {tree.length === 0 && <p className="tree-empty">This folder is empty.</p>}
      </div>
    </div>
  )
})
