import { Badge } from '@/components/ui/badge'
import { RECORD_STATUS_LABELS } from '@/lib/record-status'
import { cn } from '@/lib/utils'
import { Check, CircleAlert, CircleX, Info, Minus } from 'lucide-react'
import type { ReactNode } from 'react'

import { type RecordStatus } from '@verluma/contract'

export type StatusTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral'

type BadgeVariant = 'default' | 'secondary' | 'outline'

/**
 * 状态语义到 shadcn Badge 主题变体的映射：
 * - 正常/完成：`secondary` 浅色胶囊；
 * - 进行中：`default` 主题主色胶囊，作为唯一强调；
 * - 中性/草稿/待处理：`outline` 描边胶囊；
 * - 失败/撤回：描边胶囊配叉号，避免大量历史错误占据主色。
 * 全部复用 theme.css 的主题变量，不使用绿色等额外语义色。
 */
const TONE_VARIANT: Record<StatusTone, BadgeVariant> = {
  success: 'secondary',
  warning: 'outline',
  danger: 'outline',
  info: 'default',
  neutral: 'outline',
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
    <Badge
      data-status-tone={tone}
      variant={TONE_VARIANT[tone]}
      className={cn('font-medium', className)}
    >
      <Icon
        aria-hidden="true"
        className={
          tone === 'danger' ? 'inline-block' : 'hidden [[data-color-vision]_&]:inline-block'
        }
      />
      {children}
    </Badge>
  )
}

/** 通用启停状态徽标：启用为实心主题胶囊、停用为描边胶囊，文案来自契约枚举映射。 */
export function RecordStatusBadge({ status }: { readonly status: RecordStatus }) {
  return (
    <StatusBadge tone={status === 'active' ? 'success' : 'neutral'}>
      {RECORD_STATUS_LABELS[status]}
    </StatusBadge>
  )
}
