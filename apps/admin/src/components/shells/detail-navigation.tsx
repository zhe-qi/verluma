import { Button } from '@/components/ui/button'
import { CodeBlockCopyButton } from '@/components/ui/code-block'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { DetailNavigation } from '@/hooks/use-linked-detail-drawer'
import { m } from '@/paraglide/messages.js'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useEffect, useRef } from 'react'

function navigateDetail(event: KeyboardEvent, navigation: DetailNavigation, popup: Element) {
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.isComposing ||
    !(event.target instanceof HTMLElement) ||
    popup.closest('[inert],[aria-hidden="true"],[data-nested-dialog-open]') ||
    (event.target !== document.body &&
      event.target.closest('[role="dialog"]') !== popup &&
      !event.target.closest('[data-slot="row-actions"]')) ||
    event.target.closest(
      'input,textarea,select,[contenteditable],pre,[role="slider"],[role="tablist"],[role="combobox"]',
    )
  ) {
    return
  }
  const move =
    event.key === 'ArrowLeft'
      ? navigation.previous
      : event.key === 'ArrowRight'
        ? navigation.next
        : undefined
  if (move) {
    event.preventDefault()
    move()
  }
}

export function DetailNavigationActions({
  navigation,
  open,
}: {
  readonly navigation: DetailNavigation
  readonly open: boolean
}) {
  const actions = useRef<HTMLDivElement>(null)
  // 浮层不抢焦点，刚打开时键盘事件可能仍发给列表按钮或 body。
  useEffect(() => {
    const popup = actions.current?.closest('[role="dialog"]')
    if (!open || !popup) {
      return
    }
    const handler = (event: KeyboardEvent) => navigateDetail(event, navigation, popup)
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [open, navigation])
  const { id, index, count, previous, next } = navigation
  // 分享时不携带列表关键词、筛选项或其他临时参数。
  const link = new URL(window.location.pathname, window.location.origin)
  link.searchParams.set('detailId', id)
  return (
    <div ref={actions} className="text-muted-foreground flex shrink-0 items-center gap-1">
      {index >= 0 && (
        <div className="border-border flex items-center rounded-lg border">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={m.detail_previous()}
            aria-keyshortcuts="ArrowLeft"
            title={m.detail_previous() + ' (←)'}
            focusableWhenDisabled
            className="data-disabled:opacity-50"
            disabled={!previous}
            onClick={previous}
          >
            <ChevronLeft />
          </Button>
          <span role="status" className="min-w-12 px-1 text-center text-xs tabular-nums">
            <span aria-hidden>
              <span className="text-foreground font-medium">{index + 1}</span> / {count}
            </span>
            <span className="sr-only">{m.detail_position({ current: index + 1, count })}</span>
          </span>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={m.detail_next()}
            aria-keyshortcuts="ArrowRight"
            title={m.detail_next() + ' (→)'}
            focusableWhenDisabled
            className="data-disabled:opacity-50"
            disabled={!next}
            onClick={next}
          >
            <ChevronRight />
          </Button>
        </div>
      )}
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex" />}>
          <CodeBlockCopyButton
            key={id}
            size="icon-sm"
            aria-label={m.detail_copy_link()}
            value={link.href}
          />
        </TooltipTrigger>
        <TooltipContent>{m.detail_copy_link()}</TooltipContent>
      </Tooltip>
    </div>
  )
}
