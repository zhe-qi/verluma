import { cn } from '@/lib/utils'
import * as React from 'react'

const NarrowTableContext = React.createContext(false)

export function useNarrowTable() {
  return React.useContext(NarrowTableContext)
}

interface TableProps extends React.ComponentProps<'table'> {
  readonly trackScrollEnd?: boolean
}

function Table({ className, trackScrollEnd = false, ...props }: TableProps) {
  const containerRef = React.useRef<HTMLDivElement>(null)
  const [narrow, setNarrow] = React.useState(false)
  const [canScrollEnd, setCanScrollEnd] = React.useState(false)

  React.useEffect(() => {
    const container = containerRef.current
    const table = container?.firstElementChild
    if (!container || !table) {
      return
    }

    const updateScrollEnd = () => {
      setNarrow(container.clientWidth > 0 && container.clientWidth < 480)
      if (!trackScrollEnd) {
        return
      }
      const remaining =
        container.scrollWidth - container.clientWidth - Math.abs(container.scrollLeft)
      setCanScrollEnd(remaining > 1)
    }

    // 表格和容器宽度可能分别随数据与视口变化，滚动位置取绝对值以兼容从右向左布局。
    const observer = new ResizeObserver(updateScrollEnd)
    observer.observe(container)
    if (trackScrollEnd) {
      observer.observe(table)
      container.addEventListener('scroll', updateScrollEnd, { passive: true })
    }
    updateScrollEnd()
    return () => {
      observer.disconnect()
      container.removeEventListener('scroll', updateScrollEnd)
    }
  }, [trackScrollEnd])

  return (
    // `overflow-y: clip` 保留横向滚动，但不把包裹层变成纵向滚动容器，
    // 这样卡片滚动模式下表头可以相对外层滚动区吸顶。
    <div
      ref={containerRef}
      data-slot="table-container"
      data-can-scroll-end={trackScrollEnd && canScrollEnd ? '' : undefined}
      className="group/table-scroll relative w-full overflow-x-auto [overflow-y:clip]"
    >
      <NarrowTableContext value={narrow}>
        <table
          data-slot="table"
          className={cn('w-full caption-bottom text-sm', className)}
          {...props}
        />
      </NarrowTableContext>
    </div>
  )
}

function TableHeader({ className, ...props }: React.ComponentProps<'thead'>) {
  return (
    <thead
      data-slot="table-header"
      className={cn('bg-muted/50 [&_tr]:border-b', className)}
      {...props}
    />
  )
}

function TableBody({ className, ...props }: React.ComponentProps<'tbody'>) {
  return (
    <tbody
      data-slot="table-body"
      className={cn('[&_tr:last-child]:border-0', className)}
      {...props}
    />
  )
}

function TableRow({ className, ...props }: React.ComponentProps<'tr'>) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        'hover:bg-muted/50 has-aria-expanded:bg-muted/50 data-[state=selected]:bg-muted border-b transition-colors',
        className,
      )}
      {...props}
    />
  )
}

function TableHead({ className, scope = 'col', ...props }: React.ComponentProps<'th'>) {
  return (
    <th
      scope={scope}
      data-slot="table-head"
      className={cn(
        'bg-muted/95 text-foreground/70 sticky top-0 z-10 h-10 border-b px-4 text-start align-middle text-xs font-medium whitespace-nowrap backdrop-blur-sm [&:has([role=checkbox])]:pe-0',
        className,
      )}
      {...props}
    />
  )
}

function TableCell({ className, ...props }: React.ComponentProps<'td'>) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        'px-4 py-3 align-middle whitespace-nowrap [&:has([role=checkbox])]:pe-0',
        className,
      )}
      {...props}
    />
  )
}

export { Table, TableHeader, TableBody, TableHead, TableRow, TableCell }
