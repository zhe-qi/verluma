import { cn } from '@/lib/utils'
import { useRef, type ComponentProps } from 'react'

/** 沿用 Magic UI Glare Hover 的渐变光带，移入后独立播放至结束。 */
export function GlareHover({
  children,
  className,
  onPointerEnter,
  ...props
}: ComponentProps<'div'>) {
  const glare = useRef<HTMLSpanElement>(null)
  return (
    <div
      {...props}
      className={cn('relative overflow-hidden', className)}
      onPointerEnter={(event) => {
        onPointerEnter?.(event)
        const band = glare.current
        if (event.pointerType !== 'mouse' || !band?.getClientRects().length) {
          return
        }
        if (band.getAnimations().length > 0) {
          return
        }
        band.animate(
          [
            { backgroundPosition: '-8% -8%', opacity: 1 },
            { backgroundPosition: '68% 68%', opacity: 1 },
          ],
          650,
        )
      }}
    >
      <span
        ref={glare}
        data-slot="glare"
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 [background-image:linear-gradient(-45deg,transparent_60%,var(--glare-color,currentColor)_70%,transparent_80%)] bg-[length:250%_250%] bg-no-repeat opacity-0 motion-reduce:hidden pointer-coarse:hidden"
      />
      {children}
    </div>
  )
}
