import { mergeProps } from '@base-ui/react/merge-props'
import * as React from 'react'

function mergeRefs<T>(...refs: readonly (React.Ref<T> | undefined)[]): React.RefCallback<T> {
  return (node) => {
    for (const ref of refs) {
      if (!ref) {
        continue
      }
      if (typeof ref === 'function') {
        ref(node)
      } else {
        ref.current = node
      }
    }
  }
}

/**
 * 轻量 `asChild` 插槽封装（基于 `@base-ui/react/merge-props`），
 * 合并父子 `props` 与 React 19 `ref`，确保与 Base UI `render` 及 `TanStack Form` 组合时不丢失 ref 或事件。
 */
export function Slot({
  children,
  ref,
  ...props
}: React.HTMLAttributes<HTMLElement> & {
  readonly children?: React.ReactNode
  readonly ref?: React.Ref<HTMLElement>
}) {
  if (!React.isValidElement<Record<string, unknown>>(children)) {
    return null
  }
  const childRef = children.props.ref as React.Ref<HTMLElement> | undefined
  const merged = mergeProps(props, children.props)
  const combinedRef = ref && childRef ? mergeRefs(ref, childRef) : (ref ?? childRef)
  return React.cloneElement(children, {
    ...merged,
    ...(combinedRef ? { ref: combinedRef } : {}),
  })
}
