import { Button } from '@/components/ui/button'
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@/components/ui/message-scroller'
import { m } from '@/paraglide/messages.js'
import type { ReactNode } from 'react'

interface ConversationProps {
  readonly children: ReactNode
  readonly hasEarlier: boolean
  readonly loadingEarlier: boolean
  readonly earlierError: boolean
  readonly loadEarlier: () => void
}

export function Conversation({
  children,
  hasEarlier,
  loadingEarlier,
  earlierError,
  loadEarlier,
}: ConversationProps) {
  return (
    <MessageScrollerProvider defaultScrollPosition="end" autoScroll>
      <MessageScroller className="h-auto flex-1">
        <MessageScrollerViewport
          data-slot="ai-conversation-scroll"
          aria-label={m.ai_title()}
          preserveScrollOnPrepend
          className="focus-visible:outline-ring flex-1 focus-visible:outline-2 focus-visible:-outline-offset-2"
          onScroll={({ currentTarget }) => {
            if (hasEarlier && !loadingEarlier && !earlierError && currentTarget.scrollTop < 24) {
              loadEarlier()
            }
          }}
        >
          <MessageScrollerContent className="min-w-0 px-4 py-5">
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
        <MessageScrollerButton
          aria-label={m.ai_back_to_bottom()}
          className="rounded-full shadow-sm"
        />
      </MessageScroller>
    </MessageScrollerProvider>
  )
}
