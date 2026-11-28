type Listener = () => void

let pendingCount = 0
const listeners = new Set<Listener>()

function emit() {
  for (const listener of listeners) {
    listener()
  }
}

/**
 * 页面 chunk 懒加载进度计数：Suspense fallback 挂载时 +1、卸载时 -1，
 * 供顶部进度条在路由 pending 之外也能反映真实的页面加载过程。
 */
export function beginRouteProgress() {
  pendingCount += 1
  emit()
}

export function endRouteProgress() {
  pendingCount = Math.max(0, pendingCount - 1)
  emit()
}

export function subscribeRouteProgress(listener: Listener) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getRouteProgressPending() {
  return pendingCount > 0
}
