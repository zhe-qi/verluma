import { buttonVariants, type Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { mergeProps } from '@base-ui/react/merge-props'
import { useRender } from '@base-ui/react/use-render'
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronsLeftIcon,
  ChevronsRightIcon,
  MoreHorizontalIcon,
} from 'lucide-react'
import type * as React from 'react'

function Pagination({ className, ...props }: React.ComponentProps<'nav'>) {
  return (
    <nav
      aria-label={m.ui_pagination()}
      data-slot="pagination"
      className={cn('mx-auto flex w-full justify-center', className)}
      {...props}
    />
  )
}

function PaginationContent({ className, ...props }: React.ComponentProps<'ul'>) {
  return (
    <ul
      data-slot="pagination-content"
      className={cn('flex flex-row items-center gap-1', className)}
      {...props}
    />
  )
}

function PaginationItem({ ...props }: React.ComponentProps<'li'>) {
  return <li data-slot="pagination-item" {...props} />
}

type PaginationLinkProps = {
  isActive?: boolean
  size?: React.ComponentProps<typeof Button>['size']
} & useRender.ComponentProps<'button'>

/**
 * 分页按钮沿用 Base UI `useRender`，默认渲染 `<button>` 以支持 `onClick` / `disabled`；
 * 需要跳转链接时通过 `render={<a />}` 或路由 `<Link />` 覆盖默认标签。
 */
function PaginationLink({
  className,
  isActive,
  size = 'icon',
  render,
  ...props
}: PaginationLinkProps) {
  const defaultProps = {
    type: 'button' as const,
    'aria-current': isActive ? ('page' as const) : undefined,
    className: render
      ? className
      : cn(buttonVariants({ size, variant: isActive ? 'outline' : 'ghost' }), className),
    'data-active': isActive,
    'data-slot': 'pagination-link',
  }

  return useRender({
    defaultTagName: 'button',
    props: mergeProps<'button'>(defaultProps, props),
    render,
  })
}

function PaginationFirst({ className, ...props }: React.ComponentProps<typeof PaginationLink>) {
  return (
    <PaginationLink
      aria-label={m.ui_pagination_first()}
      title={m.ui_pagination_first()}
      className={className}
      {...props}
    >
      <ChevronsLeftIcon />
    </PaginationLink>
  )
}

function PaginationPrevious({ className, ...props }: React.ComponentProps<typeof PaginationLink>) {
  return (
    <PaginationLink
      aria-label={m.ui_pagination_previous()}
      title={m.ui_pagination_previous()}
      size="default"
      className={className}
      {...props}
    >
      <ChevronLeftIcon data-icon="inline-start" />
      <span>{m.ui_pagination_previous()}</span>
    </PaginationLink>
  )
}

function PaginationNext({ className, ...props }: React.ComponentProps<typeof PaginationLink>) {
  return (
    <PaginationLink
      aria-label={m.ui_pagination_next()}
      title={m.ui_pagination_next()}
      size="default"
      className={className}
      {...props}
    >
      <span>{m.ui_pagination_next()}</span>
      <ChevronRightIcon data-icon="inline-end" />
    </PaginationLink>
  )
}

function PaginationLast({ className, ...props }: React.ComponentProps<typeof PaginationLink>) {
  return (
    <PaginationLink
      aria-label={m.ui_pagination_last()}
      title={m.ui_pagination_last()}
      className={className}
      {...props}
    >
      <ChevronsRightIcon />
    </PaginationLink>
  )
}

function PaginationEllipsis({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      aria-hidden
      data-slot="pagination-ellipsis"
      className={cn('flex min-w-7 justify-center', className)}
      {...props}
    >
      <MoreHorizontalIcon className="size-4" />
      <span className="sr-only">{m.ui_pagination_more()}</span>
    </span>
  )
}

export {
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationFirst,
  PaginationItem,
  PaginationLast,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
}
