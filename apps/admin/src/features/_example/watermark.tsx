import { RouteFallback } from '@/components/shells/route-fallback'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Watermark } from 'watermark-js-plus'

function ExampleWatermarkLayer({
  userId,
  children,
}: {
  readonly userId: string
  readonly children: ReactNode
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')

  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) {
      return
    }

    let active = true
    const watermark = new Watermark({
      parent: host,
      content: userId,
      width: 340,
      height: 160,
      rotate: -20,
      fontSize: '14px',
      fontColor: 'oklch(0.52 0 0)',
      globalAlpha: 0.24,
      zIndex: 60,
    })
    void watermark.create().then(
      () => {
        if (active) {
          setStatus(host.childElementCount > 0 ? 'ready' : 'error')
        } else {
          watermark.destroy()
        }
      },
      () => {
        if (active) {
          setStatus('error')
        }
      },
    )

    return () => {
      active = false
      watermark.destroy()
    }
  }, [userId])

  return (
    <>
      {createPortal(
        <div
          ref={hostRef}
          aria-hidden="true"
          data-slot="example-watermark"
          className="pointer-events-none fixed inset-0 z-60"
        />,
        document.body,
      )}
      {status === 'ready' && children}
      {status === 'loading' && <RouteFallback routeId="/_authenticated/example" href="/example" />}
      {status === 'error' && <p role="alert">{m.list_error_message()}</p>}
    </>
  )
}

export function ExampleWatermark({ children }: { readonly children: ReactNode }) {
  const userId = useAuthStore((state) => state.auth.user?.id)
  return (
    userId && (
      <ExampleWatermarkLayer key={userId} userId={userId}>
        {children}
      </ExampleWatermarkLayer>
    )
  )
}
