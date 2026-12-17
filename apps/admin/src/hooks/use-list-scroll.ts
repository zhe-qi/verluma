import { useLayoutEffect, useRef } from 'react'

/** 每个缓存标签单独保留位置，不把搜索词或行数据写入存储。 */
export function useListScroll(isCardScroll: boolean, page = 1, pageSize = 20) {
  const rows = useRef<HTMLDivElement>(null)
  const position = useRef({ page, pageSize, top: 0 })

  useLayoutEffect(() => {
    const element = rows.current
    if (!element) {
      return
    }
    const viewport = isCardScroll ? element : window
    const previous = position.current
    let frame: number | undefined
    if (previous.page !== page || previous.pageSize !== pageSize) {
      position.current = { page, pageSize, top: 0 }
      viewport.scrollTo({ top: 0, behavior: 'instant' })
    } else if (previous.top) {
      const { top } = previous
      // 整页滚动时，Router 会在布局副作用执行后把窗口滚到顶部。等它提交再恢复。
      if (isCardScroll) {
        element.scrollTo({ top, behavior: 'instant' })
      } else {
        frame = requestAnimationFrame(() => window.scrollTo({ top, behavior: 'instant' }))
      }
    }

    const remember = () => {
      position.current.top = isCardScroll ? element.scrollTop : window.scrollY
    }
    viewport.addEventListener('scroll', remember, { passive: true })
    return () => {
      if (frame !== undefined) {
        cancelAnimationFrame(frame)
      }
      viewport.removeEventListener('scroll', remember)
    }
  }, [isCardScroll, page, pageSize])

  return rows
}
