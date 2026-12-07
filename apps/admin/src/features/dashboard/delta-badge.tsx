import {
  DELTA_TONE_CLASS,
  formatDelta,
  resolveDeltaTone,
} from '@/features/dashboard/dashboard-format'
import { cn } from '@/lib/utils'
import { ArrowDownRight, ArrowUpRight, Minus } from 'lucide-react'

export function DeltaBadge({
  className,
  delta,
  unit,
}: {
  readonly className?: string
  readonly delta: number
  readonly unit: 'percent' | 'points'
}) {
  const tone = resolveDeltaTone(delta)
  const Icon = tone === 'up' ? ArrowUpRight : tone === 'down' ? ArrowDownRight : Minus

  return (
    <span
      className={cn(
        'inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold tabular-nums',
        DELTA_TONE_CLASS[tone],
        className,
      )}
    >
      <Icon className="size-3" />
      {formatDelta(delta, unit)}
    </span>
  )
}
