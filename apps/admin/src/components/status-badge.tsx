import { RECORD_STATUS_LABELS } from '@/lib/record-status'
import { cn } from '@/lib/utils'
import { Check, CircleAlert, CircleX, Info, Minus } from 'lucide-react'
import type { ReactNode } from 'react'

import { type RecordStatus } from '@verluma/contract'

export type StatusTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral'

const DOT_CLASS: Record<StatusTone, string> = {
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-destructive',
  info: 'bg-blue-500 dark:bg-blue-400',
  neutral: 'bg-muted-foreground',
}

const TONE_ICON = {
  success: Check,
  warning: CircleAlert,
  danger: CircleX,
  info: Info,
  neutral: Minus,
} as const

interface StatusBadgeProps {
  readonly tone?: StatusTone
  readonly children: ReactNode
  readonly className?: string
}

/** 状态默认用圆点标识，色觉辅助模式下改用不同形状的图标。 */
export function StatusBadge({ tone = 'neutral', children, className }: StatusBadgeProps) {
  const Icon = TONE_ICON[tone]
  return (
    <span
      data-status-tone={tone}
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 text-[0.8125rem] leading-5 font-normal whitespace-nowrap',
        tone === 'neutral' ? 'text-muted-foreground' : 'text-foreground',
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'size-1.5 shrink-0 rounded-full [[data-color-vision]_&]:hidden',
          DOT_CLASS[tone],
        )}
      />
      <Icon
        aria-hidden="true"
        className="hidden size-3.5 shrink-0 [[data-color-vision]_&]:inline-block"
      />
      {children}
    </span>
  )
}

/** 通用启停状态徽标：文案来自契约枚举映射。 */
export function RecordStatusBadge({ status }: { readonly status: RecordStatus }) {
  return (
    <StatusBadge tone={status === 'active' ? 'success' : 'neutral'}>
      {RECORD_STATUS_LABELS[status]}
    </StatusBadge>
  )
}
