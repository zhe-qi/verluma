import { cn } from '@/lib/utils'
import { Handle } from '@xyflow/react'
import type { ComponentProps } from 'react'

export function BaseHandle({ className, children, ...props }: ComponentProps<typeof Handle>) {
  return (
    <Handle
      {...props}
      className={cn(
        'size-3 rounded-full border-2 border-muted-foreground bg-card transition-colors',
        className,
      )}
    >
      {children}
    </Handle>
  )
}
