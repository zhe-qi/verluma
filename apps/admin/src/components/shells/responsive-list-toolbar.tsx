import { Can } from '@/components/can'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { Ellipsis, type LucideIcon } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

import { type Permission } from '@verluma/contract/permissions'

interface SecondaryAction {
  readonly label: string
  readonly icon: LucideIcon
  readonly onClick: () => void
  readonly permission?: Permission
  readonly disabledReason?: string
}

export interface ResponsiveListToolbarOptions {
  readonly search: ReactNode
  readonly inlineFilters?: ReactNode
  readonly secondaryAction?: SecondaryAction
}

type ResponsiveListToolbarProps = ResponsiveListToolbarOptions & {
  readonly filters: ReactNode
  readonly display: ReactNode
  readonly actions: ReactNode
}

export function ResponsiveListToolbar(props: ResponsiveListToolbarProps) {
  const { secondaryAction } = props
  return (
    <Can permission={secondaryAction?.permission}>
      {({ allowed }) => (
        <ToolbarLayout {...props} secondaryAction={allowed ? secondaryAction : undefined} />
      )}
    </Can>
  )
}

function ToolbarLayout({
  search,
  inlineFilters,
  filters,
  display,
  actions,
  secondaryAction,
}: ResponsiveListToolbarProps) {
  const toolbar = useRef<HTMLDivElement>(null)
  const searchArea = useRef<HTMLDivElement>(null)
  const inlineFilterArea = useRef<HTMLDivElement>(null)
  const controls = useRef<HTMLDivElement>(null)
  const inlineAction = useRef<HTMLButtonElement>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)
  const [overflow, setOverflow] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const collapsed = overflow || menuOpen
  const hasSecondaryAction = Boolean(secondaryAction)
  const hasActions = Boolean(actions)
  const hasFilters = Boolean(filters)
  const hasInlineFilters = Boolean(inlineFilters)
  const hasDisplay = Boolean(display)

  useLayoutEffect(() => {
    const row = toolbar.current
    const searchBox = searchArea.current
    const group = controls.current
    const inline = inlineAction.current
    const more = moreButton.current
    if (!hasSecondaryAction || !row || !searchBox || !group || !inline || !more) {
      return
    }

    const measure = () => {
      const availableWidth = row.getBoundingClientRect().width
      if (availableWidth === 0) {
        return
      }

      // 收起时仍测量原按钮，以便宽度恢复后能重新展开。
      const widths = Array.from(group.children)
        .filter((item) => item !== more.parentElement)
        .map((item) => item.getBoundingClientRect().width)
        .filter((width) => width > 0)
      const groupGap = Number.parseFloat(getComputedStyle(group).columnGap)
      const rowGap = Number.parseFloat(getComputedStyle(row).columnGap)
      const searchMinWidth = Number.parseFloat(getComputedStyle(searchBox).flexBasis)
      const inlineFilterWidth = inlineFilterArea.current?.getBoundingClientRect().width ?? 0
      const searchGroupWidth = searchMinWidth + (inlineFilterWidth ? inlineFilterWidth + rowGap : 0)
      const fullWidth = widths.reduce((total, width) => total + width, 0)
      const nextOverflow =
        searchGroupWidth + rowGap + fullWidth + groupGap * (widths.length - 1) > availableWidth
      if (nextOverflow !== overflow) {
        const active = row.ownerDocument.activeElement
        restoreFocus.current ||= active === (nextOverflow ? inline : more)
        setOverflow(nextOverflow)
      }
    }

    const observer = new ResizeObserver(measure)
    observer.observe(row)
    if (inlineFilterArea.current) {
      observer.observe(inlineFilterArea.current)
    }
    for (const item of group.children) {
      observer.observe(item)
    }
    measure()
    return () => observer.disconnect()
  }, [hasSecondaryAction, overflow, hasActions, hasFilters, hasInlineFilters, hasDisplay])

  useLayoutEffect(() => {
    if (!restoreFocus.current) {
      return
    }
    const target = collapsed ? moreButton.current : inlineAction.current
    target?.focus()
    restoreFocus.current = false
  }, [collapsed])

  const SecondaryIcon = secondaryAction?.icon
  const hiddenControl = 'invisible pointer-events-none absolute start-0 top-0 w-max'

  return (
    <div
      ref={toolbar}
      className="@container/list-controls flex min-w-0 flex-wrap items-center gap-2"
      data-slot="responsive-list-toolbar"
    >
      <div className={hasInlineFilters ? 'flex min-w-0 flex-auto items-center gap-2' : 'contents'}>
        <div
          ref={searchArea}
          className="w-40 max-w-72 min-w-0 flex-[1_1_10rem] [&_[data-slot=table-search]]:w-full"
        >
          {search}
        </div>
        {inlineFilters ? (
          <div ref={inlineFilterArea} className="flex shrink-0 items-center gap-2">
            {inlineFilters}
          </div>
        ) : null}
      </div>
      <div
        ref={controls}
        className="relative ms-auto flex max-w-full flex-wrap items-center justify-end gap-2 @max-[20rem]/list-controls:gap-1"
      >
        {filters ? <div>{filters}</div> : null}
        {display ? <div>{display}</div> : null}
        {secondaryAction && SecondaryIcon ? (
          <>
            <div className={cn(collapsed && hiddenControl)}>
              <Button
                ref={inlineAction}
                type="button"
                variant="outline"
                size="lg"
                className="transition-colors"
                disabled={Boolean(secondaryAction.disabledReason)}
                title={secondaryAction.disabledReason}
                aria-description={secondaryAction.disabledReason}
                onClick={secondaryAction.onClick}
              >
                <SecondaryIcon aria-hidden />
                {secondaryAction.label}
              </Button>
            </div>
            <div className={cn(!collapsed && hiddenControl)}>
              <DropdownMenu
                open={menuOpen}
                onOpenChange={(open, details) => {
                  if (!open && !overflow && details.reason === 'escape-key') {
                    restoreFocus.current = true
                  }
                  setMenuOpen(open)
                }}
              >
                <DropdownMenuTrigger
                  ref={moreButton}
                  aria-label={m.header_more_actions()}
                  render={<Button variant="outline" size="icon-lg" className="transition-colors" />}
                >
                  <Ellipsis aria-hidden />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-max">
                  <DropdownMenuItem
                    disabled={Boolean(secondaryAction.disabledReason)}
                    title={secondaryAction.disabledReason}
                    aria-description={secondaryAction.disabledReason}
                    onClick={secondaryAction.onClick}
                  >
                    <SecondaryIcon aria-hidden />
                    {secondaryAction.label}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </>
        ) : null}
        {actions ? (
          <div className="flex max-w-full flex-wrap items-center justify-end gap-[inherit] empty:hidden">
            {actions}
          </div>
        ) : null}
      </div>
    </div>
  )
}
