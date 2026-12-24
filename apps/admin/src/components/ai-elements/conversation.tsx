import { Button } from '@/components/ui/button'
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@/components/ui/message-scroller'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useMessageScroller } from '@shadcn/react/message-scroller'
import { useLayoutEffect, type ReactNode, type RefObject } from 'react'

export type ReadingPosition = { id: string; offset: number } | null

function RestorePosition({ position }: { readonly position: RefObject<ReadingPosition> }) {
  const { scrollToMessage } = useMessageScroller()
  useLayoutEffect(() => {
    const saved = position.current
    if (saved) {
      // 等消息列表完成默认滚底，再按阅读位置定位。
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          position.current = null
          scrollToMessage(saved.id, { scrollMargin: saved.offset })
        })
      })
      return () => cancelAnimationFrame(frame)
    }
  }, [position, scrollToMessage])
  return null
}

interface ConversationProps {
  readonly page?: boolean
  readonly position?: RefObject<ReadingPosition>
  readonly children: ReactNode
  readonly hasEarlier: boolean
  readonly loadingEarlier: boolean
  readonly earlierError: boolean
  readonly loadEarlier: () => void
}

export function Conversation({
  page = false,
  position,
  children,
  hasEarlier,
  loadingEarlier,
  earlierError,
  loadEarlier,
}: ConversationProps) {
  function rememberPosition(node: HTMLDivElement) {
    if (!position || !node.clientHeight) {
      return
    }
    // 页面隐藏后视口高度会归零，在滚动时记录阅读位置。底部继续跟随最新回复。
    position.current = null
    if (node.scrollHeight - node.clientHeight - node.scrollTop <= 8) {
      return
    }
    const top = node.getBoundingClientRect().top
    for (const item of node.querySelectorAll<HTMLElement>('[data-message-id]')) {
      const rect = item.getBoundingClientRect()
      if (rect.bottom > top && item.dataset.messageId) {
        const padding = Number.parseFloat(getComputedStyle(item.parentElement!).paddingTop)
        position.current = { id: item.dataset.messageId, offset: rect.top - top - padding }
        break
      }
    }
  }
  return (
    <MessageScrollerProvider defaultScrollPosition="end" autoScroll>
      <MessageScroller className="h-auto flex-1">
        <MessageScrollerViewport
          data-slot="ai-conversation-scroll"
          aria-label={m.ai_title()}
          preserveScrollOnPrepend
          className="focus-visible:outline-ring flex-1 focus-visible:outline-2 focus-visible:-outline-offset-2"
          onScroll={({ currentTarget }) => {
            rememberPosition(currentTarget)
            if (hasEarlier && !loadingEarlier && !earlierError && currentTarget.scrollTop < 24) {
              loadEarlier()
            }
          }}
        >
          <MessageScrollerContent
            className={cn(
              'min-w-0 px-4 py-5',
              page && 'mx-auto w-full max-w-3xl gap-8 px-1 sm:px-4 sm:py-8',
            )}
          >
            {hasEarlier && (
              <Button
                variant="ghost"
                size="sm"
                className="self-center"
                disabled={loadingEarlier}
                onClick={loadEarlier}
              >
                {loadingEarlier
                  ? m.common_loading()
                  : earlierError
                    ? m.ai_load_failed()
                    : m.ai_load_earlier()}
              </Button>
            )}
            {children}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        {position && <RestorePosition position={position} />}
        <MessageScrollerButton
          aria-label={m.ai_back_to_bottom()}
          className="rounded-full shadow-sm"
        />
      </MessageScroller>
    </MessageScrollerProvider>
  )
}
