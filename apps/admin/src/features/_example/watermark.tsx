import { SecurityWatermark } from '@/components/security-watermark'
import { type ReactNode } from 'react'

export function ExampleWatermark({ children }: { readonly children: ReactNode }) {
  return (
    <SecurityWatermark pagePath="/example" circuitBreaker>
      {children}
    </SecurityWatermark>
  )
}
