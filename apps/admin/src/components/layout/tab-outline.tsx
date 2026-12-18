import { useLayoutEffect, useRef } from 'react'

// 描边中心落在半像素上，与两侧的 1px 底线接平。
function tabContour(tab: HTMLElement, fused: boolean, flushLeft: boolean) {
  const left = tab.offsetLeft + 0.5
  const right = tab.offsetLeft + tab.offsetWidth - 0.5
  const top = tab.offsetTop + 0.5
  const bottom = tab.offsetTop + tab.offsetHeight - 0.5
  const radius = fused ? 7.5 : 5.5
  const foot = fused ? -radius : radius
  const start = flushLeft ? 0 : left + foot
  const end = right - foot
  const footSweep = fused ? 0 : 1
  const arc = (turn: number, x: number, y: number) => `A ${radius} ${radius} 0 0 ${turn} ${x} ${y}`
  const path = [
    ...(flushLeft
      ? [`M 0 ${top}`]
      : [
          `M ${start} ${bottom}`,
          arc(footSweep, left, bottom - radius),
          `V ${top + radius}`,
          arc(1, left + radius, top),
        ]),
    `H ${right - radius}`,
    arc(1, right, top + radius),
    `V ${bottom - radius}`,
    arc(footSweep, end, bottom),
  ].join(' ')
  return { path, start, end }
}

export function TabOutline({
  activeKey,
  fused,
  flushLeft,
  tabs,
}: {
  readonly activeKey: string
  readonly fused: boolean
  readonly flushLeft: boolean
  readonly tabs: readonly { key: string }[]
}) {
  const svgRef = useRef<SVGSVGElement>(null)
  const activeRef = useRef<SVGPathElement>(null)
  const fillRef = useRef<SVGPathElement>(null)

  useLayoutEffect(() => {
    const list = svgRef.current?.parentElement
    const active = activeRef.current
    const fill = fillRef.current
    if (!list || !active || !fill) {
      return
    }

    const items = Array.from(list.querySelectorAll<HTMLElement>('[data-tab-key]'))
    const target = items.find((item) => item.dataset.tabKey === activeKey)
    if (!target) {
      return
    }

    const position = () => {
      const { path, start, end } = tabContour(target, fused, flushLeft)
      list.style.setProperty('--tab-start', `${start}px`)
      list.style.setProperty('--tab-end', `${end}px`)
      fill.setAttribute('d', fused ? `${path} v 2 H ${start} Z` : path + ' Z')
      active.setAttribute('d', fused ? path : path + ' Z')
    }

    position()
    const observer = new ResizeObserver(position)
    observer.observe(list)
    for (const item of items) {
      observer.observe(item)
    }
    return () => observer.disconnect()
  }, [activeKey, tabs, fused, flushLeft])

  return (
    <svg
      ref={svgRef}
      aria-hidden="true"
      width="1"
      height="1"
      className="pointer-events-none absolute top-0 left-0 z-2 overflow-visible"
      fill="none"
      strokeWidth={1}
    >
      <path ref={fillRef} className={fused ? 'fill-background' : 'fill-muted/80'} />
      <path ref={activeRef} className="stroke-border" />
    </svg>
  )
}
