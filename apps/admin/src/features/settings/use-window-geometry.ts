import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'

export interface WindowRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

interface ViewportSize {
  readonly width: number
  readonly height: number
}

const DESKTOP_MIN_VIEWPORT = 768
const VIEWPORT_MARGIN = 8
const MIN_WINDOW_WIDTH = 560
const MIN_WINDOW_HEIGHT = 420
const MIN_VISIBLE_X = 120
const MIN_VISIBLE_TOP_BAR = 48

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * 将窗口位置与尺寸约束在当前视口可见范围内，避免窗口被拖出屏幕或缩小时无法操作顶栏。
 */
export function clampWindowRect(rect: WindowRect, viewport: ViewportSize): WindowRect {
  const maxWidth = Math.max(320, viewport.width - VIEWPORT_MARGIN * 2)
  const maxHeight = Math.max(320, viewport.height - VIEWPORT_MARGIN * 2)
  const minWidth = Math.min(MIN_WINDOW_WIDTH, maxWidth)
  const minHeight = Math.min(MIN_WINDOW_HEIGHT, maxHeight)

  const width = clamp(rect.width, minWidth, maxWidth)
  const height = clamp(rect.height, minHeight, maxHeight)
  const minX = -width + Math.min(MIN_VISIBLE_X, width)
  const maxX = viewport.width - Math.min(MIN_VISIBLE_X, width)
  const minY = VIEWPORT_MARGIN
  const maxY = Math.max(VIEWPORT_MARGIN, viewport.height - MIN_VISIBLE_TOP_BAR)

  return {
    x: Math.round(clamp(rect.x, minX, maxX)),
    y: Math.round(clamp(rect.y, minY, maxY)),
    width: Math.round(width),
    height: Math.round(height),
  }
}

/**
 * 按拖拽的边/角（8 向）计算新窗口矩形，并在达到最小/最大尺寸时锁住对边不漂移。
 */
export function computeResizedRect(
  origin: WindowRect,
  edge: ResizeEdge,
  dx: number,
  dy: number,
  viewport: ViewportSize,
): WindowRect {
  const maxWidth = Math.max(320, viewport.width - VIEWPORT_MARGIN * 2)
  const maxHeight = Math.max(320, viewport.height - VIEWPORT_MARGIN * 2)
  const minWidth = Math.min(MIN_WINDOW_WIDTH, maxWidth)
  const minHeight = Math.min(MIN_WINDOW_HEIGHT, maxHeight)

  let left = origin.x
  let right = origin.x + origin.width
  let top = origin.y
  let bottom = origin.y + origin.height

  if (edge.includes('e')) {
    right = clamp(
      right + dx,
      left + minWidth,
      Math.min(left + maxWidth, viewport.width - VIEWPORT_MARGIN),
    )
  }
  if (edge.includes('w')) {
    left = clamp(left + dx, Math.max(VIEWPORT_MARGIN, right - maxWidth), right - minWidth)
  }
  if (edge.includes('s')) {
    bottom = clamp(
      bottom + dy,
      top + minHeight,
      Math.min(top + maxHeight, viewport.height - VIEWPORT_MARGIN),
    )
  }
  if (edge.includes('n')) {
    top = clamp(top + dy, Math.max(VIEWPORT_MARGIN, bottom - maxHeight), bottom - minHeight)
  }

  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.round(right - left),
    height: Math.round(bottom - top),
  }
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false
  }
  return Boolean(
    target.closest('button, input, select, textarea, a, [role="button"], [data-no-drag]'),
  )
}

interface ActiveGesture {
  readonly mode: 'drag' | 'resize'
  readonly edge?: ResizeEdge
  readonly pointerId: number
  readonly startX: number
  readonly startY: number
  readonly origin: WindowRect
}

export function useWindowGeometry(open: boolean, popupRef: React.RefObject<HTMLDivElement | null>) {
  const [rect, setRect] = useState<WindowRect | null>(null)
  const [interacting, setInteracting] = useState<'drag' | 'resize' | null>(null)
  const rectRef = useRef<WindowRect | null>(null)
  const cleanupRef = useRef<(() => void) | null>(null)

  const updateRect = useCallback((next: WindowRect | null) => {
    rectRef.current = next
    setRect(next)
  }, [])

  const stopActiveGesture = useCallback(() => {
    cleanupRef.current?.()
    cleanupRef.current = null
    setInteracting(null)
  }, [])

  const readCurrentRect = useCallback((): WindowRect | null => {
    if (rectRef.current) {
      return rectRef.current
    }
    const popup = popupRef.current
    if (!popup) {
      return null
    }
    const bounds = popup.getBoundingClientRect()
    const width = popup.offsetWidth || Math.round(bounds.width)
    const height = popup.offsetHeight || Math.round(bounds.height)
    return {
      x: Math.round(bounds.left + (bounds.width - width) / 2),
      y: Math.round(bounds.top + (bounds.height - height) / 2),
      width,
      height,
    }
  }, [popupRef])

  useEffect(() => {
    if (!open) {
      stopActiveGesture()
      return
    }

    const onWindowResize = () => {
      if (window.innerWidth < DESKTOP_MIN_VIEWPORT) {
        updateRect(null)
        return
      }
      if (rectRef.current) {
        updateRect(
          clampWindowRect(rectRef.current, {
            width: window.innerWidth,
            height: window.innerHeight,
          }),
        )
      }
    }

    window.addEventListener('resize', onWindowResize)
    return () => {
      window.removeEventListener('resize', onWindowResize)
      stopActiveGesture()
    }
  }, [open, stopActiveGesture, updateRect])

  const beginGesture = useCallback(
    (gesture: ActiveGesture) => {
      // 在 pointerdown 当帧同步挂载监听，避免高刷鼠标/触控板首帧移动早于 React effect 提交而丢帧。
      stopActiveGesture()
      updateRect(gesture.origin)
      setInteracting(gesture.mode)

      const onPointerMove = (event: PointerEvent) => {
        if (event.pointerId !== gesture.pointerId) {
          return
        }
        const dx = event.clientX - gesture.startX
        const dy = event.clientY - gesture.startY
        const viewport = { width: window.innerWidth, height: window.innerHeight }

        if (gesture.mode === 'drag') {
          updateRect(
            clampWindowRect(
              {
                ...gesture.origin,
                x: gesture.origin.x + dx,
                y: gesture.origin.y + dy,
              },
              viewport,
            ),
          )
        } else if (gesture.edge) {
          updateRect(computeResizedRect(gesture.origin, gesture.edge, dx, dy, viewport))
        }
      }

      const onPointerEnd = (event: PointerEvent) => {
        if (event.pointerId !== gesture.pointerId) {
          return
        }
        stopActiveGesture()
      }

      const onBlur = () => stopActiveGesture()

      window.addEventListener('pointermove', onPointerMove)
      window.addEventListener('pointerup', onPointerEnd)
      window.addEventListener('pointercancel', onPointerEnd)
      window.addEventListener('blur', onBlur)
      cleanupRef.current = () => {
        window.removeEventListener('pointermove', onPointerMove)
        window.removeEventListener('pointerup', onPointerEnd)
        window.removeEventListener('pointercancel', onPointerEnd)
        window.removeEventListener('blur', onBlur)
      }
    },
    [stopActiveGesture, updateRect],
  )

  const startDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (
        event.button !== 0 ||
        window.innerWidth < DESKTOP_MIN_VIEWPORT ||
        isInteractiveTarget(event.target)
      ) {
        return
      }
      const origin = readCurrentRect()
      if (!origin) {
        return
      }
      event.preventDefault()
      beginGesture({
        mode: 'drag',
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        origin,
      })
    },
    [beginGesture, readCurrentRect],
  )

  const startResize = useCallback(
    (edge: ResizeEdge) => (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0 || window.innerWidth < DESKTOP_MIN_VIEWPORT) {
        return
      }
      const origin = readCurrentRect()
      if (!origin) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      beginGesture({
        mode: 'resize',
        edge,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        origin,
      })
    },
    [beginGesture, readCurrentRect],
  )

  const resetGeometry = useCallback(
    (event?: ReactPointerEvent<HTMLElement> | React.MouseEvent<HTMLElement>) => {
      if (event && isInteractiveTarget(event.target)) {
        return
      }
      updateRect(null)
    },
    [updateRect],
  )

  return {
    rect,
    interacting,
    startDrag,
    startResize,
    resetGeometry,
  }
}
