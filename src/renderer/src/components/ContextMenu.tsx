import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { moveFocus, returnFocus } from './focus'

export interface MenuItem {
  label: string
  onSelect: () => void
  danger?: boolean
  disabled?: boolean
  separatorBefore?: boolean
}

export interface MenuRequest {
  x: number
  y: number
  items: MenuItem[]
}

export function ContextMenu({ req, onClose }: { req: MenuRequest; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ x: req.x, y: req.y })
  const [previous] = useState(() => document.activeElement)

  useLayoutEffect(() => {
    // Keep the menu inside the window.
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    setPos({ x: Math.max(8, Math.min(req.x, window.innerWidth - r.width - 8)), y: Math.max(8, Math.min(req.y, window.innerHeight - r.height - 8)) })
    el.focus()
  }, [req])

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && onClose()
    window.addEventListener('mousedown', onMouseDown)
    window.addEventListener('blur', onClose)
    return () => {
      window.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose])

  /** Gives the focus back first, so whatever the item opens finds it where it was. */
  const dismiss = () => {
    returnFocus(previous)
    onClose()
  }

  return (
    <div
      ref={ref}
      className="context-menu"
      style={{ left: pos.x, top: pos.y }}
      role="menu"
      tabIndex={-1}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape' || e.key === 'Tab') {
          e.preventDefault()
          dismiss()
        } else moveFocus(e, [...e.currentTarget.querySelectorAll<HTMLElement>('.menu-item:not(:disabled)')], true)
      }}
    >
      {req.items.map((item, i) => (
        <div key={i}>
          {item.separatorBefore && <div className="menu-sep" />}
          <button
            role="menuitem"
            className={`menu-item${item.danger ? ' danger' : ''}`}
            disabled={item.disabled}
            // One highlight at a time, whether it comes from the mouse or the keyboard.
            onMouseEnter={(e) => e.currentTarget.focus()}
            onClick={() => {
              dismiss()
              item.onSelect()
            }}
          >
            {item.label}
          </button>
        </div>
      ))}
    </div>
  )
}
