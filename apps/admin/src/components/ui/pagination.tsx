import { buttonVariants, type Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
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
      aria-label="分页"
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
    <PaginationLink aria-label="首页" title="首页" className={className} {...props}>
      <ChevronsLeftIcon />
    </PaginationLink>
  )
}

function PaginationPrevious({ className, ...props }: React.ComponentProps<typeof PaginationLink>) {
  return (
    <PaginationLink
      aria-label="上一页"
      title="上一页"
      size="default"
      className={className}
      {...props}
    >
      <ChevronLeftIcon data-icon="inline-start" />
      <span>上一页</span>
    </PaginationLink>
  )
}

function PaginationNext({ className, ...props }: React.ComponentProps<typeof PaginationLink>) {
  return (
    <PaginationLink
      aria-label="下一页"
      title="下一页"
      size="default"
      className={className}
      {...props}
    >
      <span>下一页</span>
      <ChevronRightIcon data-icon="inline-end" />
    </PaginationLink>
  )
}

function PaginationLast({ className, ...props }: React.ComponentProps<typeof PaginationLink>) {
  return (
    <PaginationLink aria-label="末页" title="末页" className={className} {...props}>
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
      <span className="sr-only">更多页码</span>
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
