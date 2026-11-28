import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import type { LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'

interface RowActionsProps {
  readonly children: ReactNode
}

/**
 * 表格行操作容器：统一右对齐、紧凑间距，与「操作」表头保持同一视觉基线。
 * 遵循社区通行的行操作规范——图标按钮 + Tooltip，破坏性操作单独用分隔线与常规操作隔开。
 */
export function RowActions({ children }: RowActionsProps) {
  return (
    <div className="flex items-center justify-end gap-0.5" data-slot="row-actions">
      {children}
    </div>
  )
}

interface RowActionProps {
  /** 中文操作名，同时作为 Tooltip 文案与无障碍名称 */
  readonly label: string
  readonly icon: LucideIcon
  readonly onClick: () => void
  /** `destructive` 用于删除等不可逆操作：默认低调，悬停时转为危险色 */
  readonly tone?: 'default' | 'destructive'
  readonly disabled?: boolean
  /** 禁用原因：悬停 Tooltip 改为展示该文案，而不是操作名 */
  readonly disabledReason?: string
}

export function RowAction({
  label,
  icon: Icon,
  onClick,
  tone = 'default',
  disabled,
  disabledReason,
}: RowActionProps) {
  const button = (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'text-muted-foreground',
        tone === 'destructive' &&
          'hover:bg-destructive/10 hover:text-destructive focus-visible:text-destructive',
      )}
    >
      <Icon aria-hidden />
    </Button>
  )
  const content = disabled ? (disabledReason ?? label) : label

  return (
    <Tooltip>
      {disabled ? (
        // 禁用按钮不派发鼠标事件，故用外层 span 承接 Tooltip，内层按钮放行指针事件。
        <TooltipTrigger render={<span className="inline-flex" />}>
          <span className="pointer-events-none inline-flex">{button}</span>
        </TooltipTrigger>
      ) : (
        <TooltipTrigger render={button} />
      )}
      <TooltipContent>{content}</TooltipContent>
    </Tooltip>
  )
}
