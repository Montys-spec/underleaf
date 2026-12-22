import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { nextIndex } from '@shared/listNav'

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex]'

const focusables = (root: HTMLElement): HTMLElement[] =>
  [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.tabIndex >= 0 && el.checkVisibility())

/** Open dialogs, the topmost last. Only that one reacts to Escape and Tab. */
const dialogs: object[] = []

export const dialogOpen = (): boolean => dialogs.length > 0

/** Gives the keyboard back to where it was, or to the editor when that place is gone. */
export function returnFocus(to: Element | null): void {
  const target = to instanceof HTMLElement && to.isConnected && to !== document.body ? to : document.querySelector<HTMLElement>('.cm-content')
  target?.focus({ preventScroll: true })
}

/** Keeps the keyboard inside a dialog while it is open, closes it with Escape, and returns the focus afterwards. */
export function useDialog(ref: RefObject<HTMLElement | null>, onClose: () => void): void {
  // Read while rendering: `autoFocus` moves the focus before any effect runs.
  const [previous] = useState(() => document.activeElement)
  const close = useRef(onClose)
  close.current = onClose

  useLayoutEffect(() => {
    const dialog = ref.current!
    const id = {}
    dialogs.push(id)
    if (!dialog.contains(document.activeElement)) (focusables(dialog)[0] ?? dialog).focus()
    const onKey = (e: KeyboardEvent) => {
      if (dialogs.at(-1) !== id) return
      if (e.key === 'Escape') {
        e.preventDefault()
        close.current()
      } else if (e.key === 'Tab') {
        const items = focusables(dialog)
        const active = document.activeElement
        const edge = e.shiftKey ? items[0] : items.at(-1)
        if (!items.length || (dialog.contains(active) && active !== edge && active !== dialog)) return
        e.preventDefault()
        ;(e.shiftKey ? items.at(-1) : items[0])?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      dialogs.splice(dialogs.indexOf(id), 1)
      // An action may already have moved the focus on purpose, for example into a file it opened.
      if (document.activeElement === document.body || dialog.contains(document.activeElement)) returnFocus(previous)
    }
  }, [previous, ref])
}

/** Moves the focus between the items of a list or menu. Returns whether the key was used. */
export function moveFocus(e: { key: string; preventDefault(): void }, items: HTMLElement[], wrap = false): boolean {
  const next = nextIndex(e.key, items.indexOf(document.activeElement as HTMLElement), items.length, wrap)
  if (next === null) return false
  e.preventDefault()
  items[next].focus()
  items[next].scrollIntoView({ block: 'nearest' })
  return true
}

/**
 * Closes a small menu on Escape or a click outside `ref` (its button and the menu), and lets the
 * arrow keys walk through its `.menu-item`s.
 */
export function usePopover(open: boolean, ref: RefObject<HTMLElement | null>, onClose: () => void): void {
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    if (!open) return
    const onMouseDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && close.current()
    const onKey = (e: KeyboardEvent) => {
      const root = ref.current
      if (!root) return
      const inside = root.contains(document.activeElement)
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close.current()
        if (inside) root.querySelector<HTMLElement>('[aria-expanded]')?.focus()
      } else if (inside && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        if (moveFocus(e, [...root.querySelectorAll<HTMLElement>('.menu-item:not(:disabled)')], true)) e.stopPropagation()
      }
    }
    window.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open, ref])
}

/** The current width of an element, for toolbars that adapt to their pane. */
export function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current!
    setWidth(el.clientWidth)
    const observer = new ResizeObserver(() => setWidth(el.clientWidth))
    observer.observe(el)
    return () => observer.disconnect()
  }, [ref])
  return width
}
