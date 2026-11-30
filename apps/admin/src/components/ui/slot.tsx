import { useRender } from '@base-ui/react/use-render'
import * as React from 'react'

export function Slot({
  children,
  ref,
  ...props
}: React.HTMLAttributes<HTMLElement> & {
  readonly children?: React.ReactNode
  readonly ref?: React.Ref<HTMLElement>
}) {
  const render = React.isValidElement(children) ? children : undefined
  return useRender({ render, enabled: render !== undefined, props, ref })
}
