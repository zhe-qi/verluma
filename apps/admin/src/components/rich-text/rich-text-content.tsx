import './rich-text.css'

import { isPlainMarkdownLine } from '@/lib/plain-markdown'
import { lazy, useEffect, useRef } from 'react'

const MarkdownContent = lazy(() => import('./markdown-content'))

interface ContentProps {
  readonly value: string
  readonly onReady?: () => void
}

export default function RichTextContent(props: ContentProps) {
  // 公告启用了 Markdown 单换行，空行与复杂排版仍由编辑器解析。
  return props.value.split('\n').every(isPlainMarkdownLine) ? (
    <PlainContent {...props} />
  ) : (
    <MarkdownContent {...props} />
  )
}

function PlainContent({ value, onReady }: ContentProps) {
  const notified = useRef<string | null>(null)
  useEffect(() => {
    if (onReady && notified.current !== value) {
      notified.current = value
      onReady()
    }
  }, [value, onReady])

  return (
    <div role="document" className="rich-text break-words whitespace-pre-wrap">
      <p>{value}</p>
    </div>
  )
}
