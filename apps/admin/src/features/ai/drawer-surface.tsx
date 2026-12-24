import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore, type AiTableTarget } from '@/stores/ai-assistant-store'
import { useRef, type PointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

const minWidth = 320
const maxWidth = 720
const minHeight = 320
const floatingInset = 16
const defaultFloatingHeight = 'min(48rem, 85dvh, calc(100dvh - 4.5rem))'

interface ResizeHandle {
  readonly label: () => string
  readonly x: -1 | 0 | 1
  readonly y: -1 | 0 | 1
  readonly className: string
}

const leftResizeHandle: ResizeHandle = {
  label: m.ai_resize,
  x: -1,
  y: 0,
  className: 'inset-y-0 -left-1.5 z-10 w-3 cursor-col-resize',
}

const floatingResizeHandles: readonly ResizeHandle[] = [
  leftResizeHandle,
  {
    label: m.ai_resize_right,
    x: 1,
    y: 0,
    className: 'inset-y-0 -right-1 z-10 w-2 cursor-ew-resize',
  },
  { label: m.ai_resize_top, x: 0, y: -1, className: 'inset-x-0 -top-1 z-10 h-2 cursor-ns-resize' },
  {
    label: m.ai_resize_bottom,
    x: 0,
    y: 1,
    className: 'inset-x-0 -bottom-1 z-10 h-2 cursor-ns-resize',
  },
  {
    label: m.ai_resize_top_left,
    x: -1,
    y: -1,
    className: '-top-1 -left-1 z-20 size-3 cursor-nwse-resize',
  },
  {
    label: m.ai_resize_top_right,
    x: 1,
    y: -1,
    className: '-top-1 -right-1 z-20 size-3 cursor-nesw-resize',
  },
  {
    label: m.ai_resize_bottom_left,
    x: -1,
    y: 1,
    className: '-bottom-1 -left-1 z-20 size-3 cursor-nesw-resize',
  },
  {
    label: m.ai_resize_bottom_right,
    x: 1,
    y: 1,
    className: '-right-1 -bottom-1 z-20 size-3 cursor-nwse-resize',
  },
]

type PanelDrag =
  | {
      readonly kind: 'resize'
      readonly pointerId: number
      readonly x: number
      readonly y: number
      readonly bounds: DOMRect
      readonly handle: ResizeHandle
    }
  | {
      readonly kind: 'move'
      readonly pointerId: number
      readonly x: number
      readonly y: number
      readonly bounds: DOMRect
    }

function limitSize(size: number, min: number, max: number) {
  return Math.min(max, Math.max(min, size))
}

export function DrawerSurface({
  desktop,
  open,
  tableTarget,
  children,
}: {
  readonly desktop: boolean
  readonly open: boolean
  readonly tableTarget: AiTableTarget | null
  readonly children: ReactNode
}) {
  const homeTarget = useAiAssistantStore((state) => state.homeTarget)
  const pinned = useAiAssistantStore((state) => state.pinned)
  const position = useAiAssistantStore((state) => state.floatingPosition)
  const height = useAiAssistantStore((state) => state.floatingHeight)
  const drag = useRef<PanelDrag | null>(null)
  const { setOpen, setWidth, setFloatingPosition, resizeFloating } = useAiAssistantStore.getState()
  const floatingHeight =
    height === undefined
      ? defaultFloatingHeight
      : `min(${height}px, calc(100dvh - ${2 * floatingInset}px))`

  function startResize(event: PointerEvent<HTMLButtonElement>, handle: ResizeHandle) {
    const bounds = event.currentTarget.parentElement?.getBoundingClientRect()
    if (!event.isPrimary || event.button !== 0 || !bounds) {
      return
    }
    drag.current = {
      kind: 'resize',
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      bounds,
      handle,
    }
    event.preventDefault()
    event.currentTarget.focus({ preventScroll: true })
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function resizePanel(bounds: DOMRect, handle: ResizeHandle, dx: number, dy: number) {
    const { clientWidth, clientHeight } = document.documentElement
    const widthLimit = Math.min(maxWidth, Math.floor(clientWidth / 2))
    const nextWidth = Math.round(bounds.width + dx * handle.x)
    if (pinned) {
      setWidth(limitSize(nextWidth, minWidth, widthLimit))
      return
    }

    const horizontalSpace = handle.x < 0 ? bounds.right : clientWidth - bounds.left
    const verticalSpace = handle.y < 0 ? bounds.bottom : clientHeight - bounds.top
    const width = limitSize(
      nextWidth,
      minWidth,
      Math.min(widthLimit, horizontalSpace - floatingInset),
    )
    const height = limitSize(
      bounds.height + dy * handle.y,
      minHeight,
      verticalSpace - floatingInset,
    )

    resizeFloating({
      ...(handle.x ? { width } : {}),
      ...(handle.y ? { floatingHeight: height } : {}),
      floatingPosition: {
        right: handle.x > 0 ? clientWidth - bounds.left - width : clientWidth - bounds.right,
        top: handle.y < 0 ? bounds.bottom - height : bounds.top,
      },
    })
  }

  function startMove(event: PointerEvent<HTMLElement>) {
    if (
      pinned ||
      !event.isPrimary ||
      event.button !== 0 ||
      !(event.target instanceof Element) ||
      !event.target.closest('[data-ai-move-handle]') ||
      event.target.closest('button')
    ) {
      return
    }
    drag.current = {
      kind: 'move',
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      bounds: event.currentTarget.getBoundingClientRect(),
    }
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function moveDrag(event: PointerEvent<HTMLElement>) {
    const active = drag.current
    if (active?.pointerId !== event.pointerId) {
      return
    }
    const dx = event.clientX - active.x
    const dy = event.clientY - active.y
    if (active.kind === 'resize') {
      resizePanel(active.bounds, active.handle, dx, dy)
      return
    }
    const { clientWidth, clientHeight } = document.documentElement
    const { right, top, width, height } = active.bounds
    setFloatingPosition({
      right: Math.max(
        floatingInset,
        Math.min(clientWidth - width - floatingInset, clientWidth - right - dx),
      ),
      top: Math.max(floatingInset, Math.min(clientHeight - height - floatingInset, top + dy)),
    })
  }

  function finishDrag(event: PointerEvent<HTMLElement>) {
    if (drag.current?.pointerId === event.pointerId) {
      drag.current = null
    }
  }

  if (homeTarget && !tableTarget) {
    return createPortal(
      <section
        data-slot="ai-assistant"
        data-ai-mode="home"
        aria-label={m.nav_ai_agent()}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        {children}
      </section>,
      homeTarget,
    )
  }

  if (tableTarget) {
    return createPortal(
      <aside
        data-slot="ai-assistant"
        data-ai-mode="table"
        aria-label={m.ai_title()}
        className="bg-background flex size-full min-h-0 min-w-0 flex-col"
      >
        {children}
      </aside>,
      tableTarget.element,
    )
  }

  return desktop ? (
    <aside
      data-slot="ai-assistant"
      data-ai-dock={open && pinned ? '' : undefined}
      data-ai-mode={pinned ? 'docked' : 'floating'}
      aria-label={m.ai_title()}
      onPointerDown={startMove}
      onPointerMove={moveDrag}
      onLostPointerCapture={finishDrag}
      style={
        pinned
          ? undefined
          : {
              height: floatingHeight,
              right: `clamp(${floatingInset}px, ${position.right}px, calc(100% - var(--ai-panel-width) - ${floatingInset}px))`,
              top: `clamp(${floatingInset}px, ${position.top}px, calc(100% - ${floatingHeight} - ${floatingInset}px))`,
            }
      }
      className={cn(
        'group/assistant bg-background w-(--ai-panel-width) min-w-0 shrink-0 flex-col',
        pinned
          ? 'sticky top-0 h-dvh self-start border-s'
          : 'fixed z-50 rounded-xl border shadow-xl',
        open ? 'flex' : 'hidden',
      )}
    >
      {(pinned ? [leftResizeHandle] : floatingResizeHandles).map((handle) => (
        <button
          key={`${handle.x},${handle.y}`}
          type="button"
          aria-label={handle.label()}
          title={handle.label()}
          className={cn(
            'focus-visible:outline-ring absolute touch-none outline-none select-none focus-visible:outline-2',
            handle.className,
            pinned &&
              'hover:after:bg-border focus-visible:after:bg-ring active:after:bg-ring after:absolute after:inset-y-0 after:left-1/2 after:w-0.5',
          )}
          onPointerDown={(event) => startResize(event, handle)}
          onKeyDown={(event) => {
            const dx =
              handle.x && (event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0)
            const dy =
              handle.y && (event.key === 'ArrowUp' ? -16 : event.key === 'ArrowDown' ? 16 : 0)
            const bounds = event.currentTarget.parentElement?.getBoundingClientRect()
            if (bounds && (dx || dy)) {
              event.preventDefault()
              resizePanel(bounds, handle, dx, dy)
            }
          }}
        />
      ))}
      {children}
    </aside>
  ) : (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetContent
        side="bottom"
        variant="flush"
        keepMounted
        showCloseButton={false}
        data-slot="ai-assistant"
        className="min-w-0 gap-0 rounded-t-2xl data-[side=bottom]:h-[min(90dvh,54rem)]"
      >
        <SheetTitle className="sr-only">{m.ai_title()}</SheetTitle>
        {children}
      </SheetContent>
    </Sheet>
  )
}
