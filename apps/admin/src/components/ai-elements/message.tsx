import 'streamdown/styles.css'

import { Bubble, BubbleContent } from '@/components/ui/bubble'
import { Message as ShadcnMessage, MessageContent } from '@/components/ui/message'
import type { ReactNode } from 'react'
import { Streamdown } from 'streamdown'

export function Message({
  role,
  children,
}: {
  readonly role: 'user' | 'assistant' | 'system'
  readonly children: ReactNode
}) {
  return (
    <ShadcnMessage align={role === 'user' ? 'end' : 'start'} data-ai-role={role}>
      <MessageContent className="leading-relaxed">
        {role === 'user' ? (
          <Bubble align="end" variant="muted">
            <BubbleContent>{children}</BubbleContent>
          </Bubble>
        ) : (
          children
        )}
      </MessageContent>
    </ShadcnMessage>
  )
}

export function MessageText({
  text,
  markdown = false,
  streaming = false,
}: {
  readonly text: string
  readonly markdown?: boolean
  readonly streaming?: boolean
}) {
  return markdown ? (
    <Streamdown
      dir="auto"
      mode={streaming ? 'streaming' : 'static'}
      isAnimating={streaming}
      controls={false}
      skipHtml
      disallowedElements={['img']}
      components={{ a: ({ children }) => <span className="underline">{children}</span> }}
      className="min-w-0 wrap-anywhere [&_pre]:max-w-full [&_pre]:overflow-x-auto"
    >
      {text}
    </Streamdown>
  ) : (
    <p dir="auto" className="whitespace-pre-wrap">
      {text}
    </p>
  )
}
