import { m } from '@/paraglide/messages.js'
import { useRef, useState } from 'react'

const clamp = (width: number) => Math.max(80, Math.min(800, Math.round(width)))

export function ColumnResizer({
  label,
  width,
  onResize,
}: {
  readonly label: string
  readonly width?: number
  readonly onResize: (width: number | undefined) => void
}) {
  const drag = useRef<{ x: number; start: number; direction: number } | null>(null)
  const [offset, setOffset] = useState<number>()
  const hint = m.list_resize_column({ label })
  return (
    <button
      type="button"
      title={hint}
      aria-label={hint}
      className="group/resize focus-visible:ring-ring absolute inset-y-0 end-0 z-10 flex w-2 cursor-col-resize touch-none items-center justify-center outline-none select-none focus-visible:ring-1"
      style={{ transform: offset === undefined ? undefined : `translateX(${offset}px)` }}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) {
          return
        }
        const element = event.currentTarget
        element.setPointerCapture(event.pointerId)
        drag.current = {
          x: event.clientX,
          start: element.closest('th')!.offsetWidth,
          direction: getComputedStyle(element).direction === 'rtl' ? -1 : 1,
        }
      }}
      onPointerMove={(event) => {
        const initial = drag.current
        if (!initial || !event.currentTarget.hasPointerCapture(event.pointerId)) {
          return
        }
        const next = clamp(initial.start + (event.clientX - initial.x) * initial.direction)
        setOffset((next - initial.start) * initial.direction)
      }}
      onPointerUp={(event) => {
        const initial = drag.current
        if (initial && Math.abs(event.clientX - initial.x) > 2) {
          onResize(clamp(initial.start + (event.clientX - initial.x) * initial.direction))
        }
      }}
      onLostPointerCapture={() => {
        drag.current = null
        setOffset(undefined)
      }}
      onDoubleClick={() => onResize(undefined)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onResize(undefined)
        }
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          const right = getComputedStyle(event.currentTarget).direction !== 'rtl'
          const delta = (event.key === 'ArrowRight') === right ? 16 : -16
          onResize(clamp((width ?? event.currentTarget.closest('th')!.offsetWidth) + delta))
        }
      }}
    >
      <span className="group-hover/resize:bg-primary group-focus-visible/resize:bg-primary group-active/resize:bg-primary h-4 w-px group-active/resize:h-full" />
    </button>
  )
}
