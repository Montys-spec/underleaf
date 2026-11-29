import { useCallback } from 'react'

/** A vertical drag handle; reports the pointer's x-position while dragging. */
export function Splitter({ onDrag, onDoubleClick }: { onDrag: (clientX: number) => void; onDoubleClick?: () => void }) {
  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault()
      const el = e.currentTarget
      el.setPointerCapture(e.pointerId)
      document.body.classList.add('resizing')
      const move = (ev: PointerEvent) => onDrag(ev.clientX)
      const finish = () => {
        document.body.classList.remove('resizing')
        el.removeEventListener('pointermove', move)
        el.removeEventListener('pointerup', finish)
        el.removeEventListener('pointercancel', finish)
        el.removeEventListener('lostpointercapture', finish)
      }
      el.addEventListener('pointermove', move)
      el.addEventListener('pointerup', finish)
      el.addEventListener('pointercancel', finish)
      el.addEventListener('lostpointercapture', finish)
    },
    [onDrag]
  )
  return <div className="splitter" onPointerDown={onPointerDown} onDoubleClick={onDoubleClick} role="separator" aria-orientation="vertical" />
}
