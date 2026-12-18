import { Badge } from '@/components/ui/badge'
import { RECORD_STATUS_LABELS } from '@/lib/record-status'
import { cn } from '@/lib/utils'
import { Check, CircleAlert, CircleX, Info, Minus } from 'lucide-react'
import type { ReactNode } from 'react'

import { type RecordStatus } from '@verluma/contract'

export type StatusTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral'

const TONE_CLASS: Record<StatusTone, string> = {
  success: 'bg-secondary text-secondary-foreground border-transparent',
  warning: 'border-transparent bg-amber-50 text-amber-900 dark:bg-amber-400/10 dark:text-amber-300',
  danger: 'border-transparent bg-rose-50 text-rose-700 dark:bg-rose-400/10 dark:text-rose-300',
  info: 'border-transparent bg-primary/10 text-foreground',
  neutral: 'text-muted-foreground',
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

/** 列表状态徽标：统一走 shadcn Badge 的主题变体，避免各页手写颜色。 */
export function StatusBadge({ tone = 'neutral', children, className }: StatusBadgeProps) {
  const Icon = TONE_ICON[tone]
  return (
    <Badge data-status-tone={tone} variant="outline" className={cn(TONE_CLASS[tone], className)}>
      {tone === 'success' && (
        <span
          aria-hidden="true"
          className="size-1.5 rounded-full bg-emerald-500 [[data-color-vision]_&]:hidden"
        />
      )}
      <Icon
        aria-hidden="true"
        className={
          tone === 'danger' || tone === 'info'
            ? 'inline-block'
            : 'hidden [[data-color-vision]_&]:inline-block'
        }
      />
      {children}
    </Badge>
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
