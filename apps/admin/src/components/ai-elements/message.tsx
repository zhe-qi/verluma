import { Bubble, BubbleContent } from '@/components/ui/bubble'
import { Message as ShadcnMessage, MessageContent } from '@/components/ui/message'
import { Skeleton } from '@/components/ui/skeleton'
import { isPlainMarkdownLine } from '@/lib/plain-markdown'
import { lazy, Suspense, type ReactNode } from 'react'

const MessageMarkdown = lazy(() => import('./message-markdown'))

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
  // 英文流式输出常在词尾停顿，单个尾空格不应触发解析器下载。
  const line = streaming && text.endsWith(' ') ? text.slice(0, -1) : text
  return markdown && !isPlainMarkdownLine(line) ? (
    <Suspense fallback={<Skeleton className="h-5 w-32" />}>
      <MessageMarkdown text={text} streaming={streaming} />
    </Suspense>
  ) : (
    <p
      dir="auto"
      className={markdown ? 'wrap-anywhere whitespace-pre-wrap' : 'whitespace-pre-wrap'}
    >
      {text}
    </p>
  )
}
