import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useLayoutEffect, useRef, useState } from 'react'

import type { DashboardRange } from '@verluma/contract'

const RANGE_OPTIONS = [
  { value: '7d', label: m.dashboard_last_7_days },
  { value: '30d', label: m.dashboard_last_30_days },
  { value: '90d', label: m.dashboard_last_13_weeks },
] as const satisfies ReadonlyArray<{ value: DashboardRange; label: () => string }>

export function DashboardRangePicker({
  range,
  onChange,
}: {
  readonly range: DashboardRange
  readonly onChange: (value: DashboardRange) => void
}) {
  const isMobile = useIsMobile()
  const anchorRef = useRef<HTMLDivElement>(null)
  const [docked, setDocked] = useState(false)

  useLayoutEffect(() => {
    const anchor = anchorRef.current
    if (!isMobile || !anchor) {
      return
    }

    // 观察卡片中保留的原位。控件吸顶或归位时，趋势图的高度都保持稳定。
    const inset = getComputedStyle(anchor).scrollMarginTop
    const measure = () => {
      const { left, top } = anchor.getBoundingClientRect()
      anchor.style.setProperty('--range-origin-left', `${left}px`)
      setDocked(top < Number.parseFloat(inset))
    }
    measure()
    const observer = new IntersectionObserver(measure, {
      rootMargin: `-${inset} 0px 0px`,
      threshold: [0, 1],
    })
    observer.observe(anchor)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [isMobile])

  return (
    <div
      ref={anchorRef}
      className="ms-auto max-md:h-11 max-md:w-[clamp(8.75rem,44vw,12rem)] max-md:scroll-mt-[max(0px,calc(var(--shell-sticky-offset)-0.375rem))]"
    >
      {isMobile && docked && (
        <div
          aria-hidden="true"
          className="dashboard-range-glass pointer-events-none fixed inset-x-0 top-(--shell-sticky-offset) z-20 h-8 motion-safe:transition-opacity motion-safe:duration-200 starting:opacity-0"
        />
      )}
      <div
        role="group"
        aria-label={m.dashboard_range()}
        data-docked={isMobile && docked ? true : undefined}
        className={cn(
          'grid grid-cols-3',
          isMobile
            ? 'dashboard-range-options isolate before:pointer-events-none before:absolute before:inset-x-0 before:inset-y-1.5 before:-z-1 before:rounded-full before:bg-muted before:ring-1 before:ring-border data-docked:before:opacity-0'
            : 'border-border bg-muted gap-0.5 rounded-lg border p-0.5',
        )}
      >
        {RANGE_OPTIONS.map(({ value, label }) => (
          <button
            key={value}
            type="button"
            aria-pressed={value === range}
            onClick={() => onChange(value)}
            className={cn(
              'text-muted-foreground focus-visible:ring-ring cursor-pointer rounded-md font-medium outline-none focus-visible:ring-2 aria-pressed:text-foreground aria-pressed:font-semibold',
              isMobile
                ? 'relative min-h-11 px-0.5 text-xs leading-tight aria-pressed:after:absolute aria-pressed:after:inset-x-0 aria-pressed:after:bottom-2 aria-pressed:after:mx-auto aria-pressed:after:h-0.5 aria-pressed:after:w-4 aria-pressed:after:rounded-full aria-pressed:after:bg-primary'
                : 'min-h-8 px-2.5 py-1 text-[0.71875rem] hover:text-foreground aria-pressed:bg-card aria-pressed:shadow-sm',
            )}
          >
            {label()}
          </button>
        ))}
      </div>
    </div>
  )
}
