import {
  beginRouteProgress,
  endRouteProgress,
  getRouteProgressPending,
  subscribeRouteProgress,
} from '@/app/routing/route-progress'
import { useRouterState } from '@tanstack/react-router'
import { useEffect, useState, useSyncExternalStore } from 'react'

const SHOW_DELAY_MS = 140
const SETTLE_DELAY_MS = 80
const FADE_DURATION_MS = 150

/**
 * 作为 Suspense fallback 使用：本身不渲染任何内容，仅驱动顶部进度条，
 * 从而把「内容区 loading」统一收敛到顶部进度条。
 */
export function RouteProgressSignal() {
  useEffect(() => {
    beginRouteProgress()
    return () => endRouteProgress()
  }, [])
  return null
}

export function NavigationProgress() {
  const status = useRouterState({ select: (state) => state.status })
  const chunkPending = useSyncExternalStore(
    subscribeRouteProgress,
    getRouteProgressPending,
    getRouteProgressPending,
  )
  const [visible, setVisible] = useState(false)
  const active = status === 'pending' || chunkPending

  useEffect(() => {
    if (active === visible) {
      return
    }

    // 等待信号交接和淡出期间保留进度条，下一次导航可以沿用当前动画。
    const timer = window.setTimeout(
      () => setVisible(active),
      active ? SHOW_DELAY_MS : SETTLE_DELAY_MS + FADE_DURATION_MS,
    )
    return () => window.clearTimeout(timer)
  }, [active, visible])

  if (!visible) {
    return null
  }

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-x-0 top-0 z-[100] h-0.5 transition-opacity ease-out"
      style={{
        opacity: active ? 1 : 0,
        transitionDelay: active ? undefined : `${SETTLE_DELAY_MS}ms`,
        transitionDuration: `${FADE_DURATION_MS}ms`,
      }}
    >
      <div className="navigation-progress-fill bg-muted-foreground h-full origin-left" />
    </div>
  )
}
