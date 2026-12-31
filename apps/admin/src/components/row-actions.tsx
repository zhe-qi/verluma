import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Separator } from '@/components/ui/separator'
import { useNarrowTable } from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useLayout } from '@/context/layout-provider'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { Ellipsis, type LucideIcon } from 'lucide-react'
import { Fragment, type ReactNode } from 'react'

interface RowActionsProps {
  readonly children: ReactNode
}

/**
 * 表格行操作容器：统一右对齐、紧凑间距，与「操作」表头保持同一视觉基线。
 */
export function RowActions({ children }: RowActionsProps) {
  return (
    <div className="inline-flex items-center gap-0.5 align-middle" data-slot="row-actions">
      {children}
    </div>
  )
}

interface RowActionProps {
  /** 操作名称，用于文字按钮、Tooltip 和无障碍标签 */
  readonly label: string
  readonly icon: LucideIcon
  readonly onClick: () => void
  /** `destructive` 用于删除等不可逆操作：默认低调，悬停时转为危险色 */
  readonly tone?: 'default' | 'destructive'
  readonly disabled?: boolean
  /** 禁用原因：悬停 Tooltip 改为展示该文案，而不是操作名 */
  readonly disabledReason?: string
}

export function RowActionList({ actions }: { readonly actions: readonly RowActionProps[] }) {
  const { tableActionButtonType } = useLayout()
  const narrow = useNarrowTable()
  const showText = tableActionButtonType === 'text' && !narrow
  const inlineCount = narrow && actions.length > 1 ? 0 : actions.length > 3 ? 2 : actions.length
  const inlineActions = actions.slice(0, inlineCount)
  const overflowActions = actions.slice(inlineCount)

  return (
    <RowActions>
      {inlineActions.map((action, index) => (
        <Fragment key={action.label}>
          {action.tone === 'destructive' && index > 0 && (
            <Separator orientation="vertical" className="mx-0.5 h-4" />
          )}
          <RowAction {...action} disabled={action.disabled || Boolean(action.disabledReason)} />
        </Fragment>
      ))}
      {overflowActions.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size={showText ? 'sm' : 'icon-sm'}
                className="text-muted-foreground"
              />
            }
            aria-label={m.header_more_actions()}
          >
            {showText ? m.header_more_actions() : <Ellipsis aria-hidden />}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-max max-w-64">
            {overflowActions.map(
              ({ label, icon: Icon, onClick, tone, disabled, disabledReason }, index) => (
                <Fragment key={label}>
                  {tone === 'destructive' && index > 0 && <DropdownMenuSeparator />}
                  <DropdownMenuItem
                    variant={tone}
                    aria-label={label}
                    aria-description={disabledReason}
                    disabled={disabled || Boolean(disabledReason)}
                    onClick={onClick}
                  >
                    <Icon aria-hidden />
                    <span>
                      {label}
                      {disabledReason && (
                        <span className="text-muted-foreground block text-xs">
                          {disabledReason}
                        </span>
                      )}
                    </span>
                  </DropdownMenuItem>
                </Fragment>
              ),
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </RowActions>
  )
}

export function RowAction({
  label,
  icon: Icon,
  onClick,
  tone = 'default',
  disabled,
  disabledReason,
}: RowActionProps) {
  const { tableActionButtonType } = useLayout()
  const narrow = useNarrowTable()
  const showText = tableActionButtonType === 'text' && !narrow
  const button = (
    <Button
      variant="ghost"
      size={showText ? 'sm' : 'icon-sm'}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'text-muted-foreground',
        tone === 'destructive' &&
          'hover:bg-destructive/10 hover:text-destructive focus-visible:text-destructive',
      )}
    >
      {showText ? label : <Icon aria-hidden />}
    </Button>
  )
  const content = disabled ? (disabledReason ?? label) : label

  return (
    <Tooltip disabled={showText && (!disabled || !disabledReason)}>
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
