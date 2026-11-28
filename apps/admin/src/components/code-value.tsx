import { cn } from '@/lib/utils'
import type { ReactNode } from 'react'

interface CodeValueProps {
  readonly children: ReactNode
  readonly title?: string
  readonly className?: string
}

/**
 * 列表中的编码类值（部门编码、字典编码、参数键等）：等宽字体 + 中性底色，
 * 与名称等正文拉开层级，避免满屏加粗编码抢视觉焦点。
 */
export function CodeValue({ children, title, className }: CodeValueProps) {
  return (
    <code
      title={title}
      className={cn(
        'border-border/60 bg-muted/60 text-foreground/80 inline-flex max-w-full items-center truncate rounded-md border px-1.5 py-0.5 font-mono text-xs leading-4 font-medium',
        className,
      )}
    >
      {children}
    </code>
  )
}
