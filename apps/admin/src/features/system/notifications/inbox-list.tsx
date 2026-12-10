import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { m } from '@/paraglide/messages.js'
import type { InfiniteData, UseInfiniteQueryResult } from '@tanstack/react-query'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { Bell } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

type InboxQuery<Item> = Pick<
  UseInfiniteQueryResult<InfiniteData<{ items: readonly Item[] }>>,
  | 'data'
  | 'fetchNextPage'
  | 'hasNextPage'
  | 'isError'
  | 'isFetching'
  | 'isFetchingNextPage'
  | 'isFetchNextPageError'
  | 'isPending'
  | 'refetch'
>

interface InboxListProps<Item> {
  readonly active: boolean
  readonly query: InboxQuery<Item>
  readonly emptyLabel: string
  readonly estimatedRowHeight: number
  readonly renderItem: (item: Item) => ReactNode
}

export function InboxList<Item extends { id: string }>({
  active,
  query,
  emptyLabel,
  estimatedRowHeight,
  renderItem,
}: InboxListProps<Item>) {
  // 虚拟器实例的引用固定，其内部可见范围会随滚动更新。
  'use no memo'

  const scrollRef = useRef<HTMLDivElement>(null)
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const { fetchNextPage, hasNextPage, isFetching, isFetchNextPageError } = query
  const pages = query.data?.pages
  const items = useMemo(() => pages?.flatMap((page) => page.items) ?? [], [pages])
  const focusedIndex = focusedId === null ? -1 : items.findIndex(({ id }) => id === focusedId)
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: useCallback((index) => items[index]?.id ?? index, [items]),
    estimateSize: () => estimatedRowHeight,
    gap: 4,
    overscan: 5,
    rangeExtractor: useCallback(
      (range) => {
        const indexes = defaultRangeExtractor(range)
        // 滚动时保留持有键盘焦点的行，避免焦点跳出弹层。
        if (focusedIndex >= 0 && !indexes.includes(focusedIndex)) {
          return [...indexes, focusedIndex].sort((left, right) => left - right)
        }
        return indexes
      },
      [focusedIndex],
    ),
  })
  const rows = virtualizer.getVirtualItems()
  // 用实际可见范围判定，保留焦点的行与预渲染的行不参与翻页。
  const visibleEndIndex = virtualizer.range?.endIndex
  const nearEnd = visibleEndIndex !== undefined && visibleEndIndex >= items.length - 3

  useEffect(() => {
    if (active && nearEnd && hasNextPage && !isFetching && !isFetchNextPageError) {
      void fetchNextPage({ cancelRefetch: false })
    }
  }, [active, nearEnd, pages, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage])

  if (query.isPending) {
    const style = { height: estimatedRowHeight }
    return (
      <div className="space-y-1 p-2">
        <Skeleton style={style} />
        <Skeleton style={style} />
        <Skeleton style={style} />
      </div>
    )
  }

  if (items.length === 0) {
    return (
      <div className="text-muted-foreground flex flex-col items-center gap-1 px-3 py-10 text-center">
        <Bell aria-hidden="true" className="size-6 opacity-40" />
        <p className="text-sm">{query.isError ? m.list_load_failed() : emptyLabel}</p>
        {query.isError && (
          <Button variant="ghost" size="xs" onClick={() => void query.refetch()}>
            {m.common_retry()}
          </Button>
        )}
      </div>
    )
  }

  return (
    <div ref={scrollRef} data-slot="inbox-scroll" className="max-h-96 overflow-y-auto p-1">
      <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
        {rows.map((row) => {
          const item = items[row.index]
          return (
            <div
              key={row.key}
              ref={virtualizer.measureElement}
              data-index={row.index}
              className="absolute inset-x-0 top-0 flex"
              style={{ transform: `translateY(${row.start}px)` }}
              onFocus={() => setFocusedId(item.id)}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) {
                  setFocusedId(null)
                }
              }}
            >
              {renderItem(item)}
            </div>
          )
        })}
      </div>
      {query.isFetchingNextPage && (
        <p role="status" className="text-muted-foreground p-2 text-center text-xs">
          {m.inbox_loading_more()}
        </p>
      )}
      {isFetchNextPageError && (
        <Button
          variant="ghost"
          size="xs"
          className="w-full"
          disabled={isFetching}
          onClick={() => void fetchNextPage({ cancelRefetch: false })}
        >
          {m.common_retry()}
        </Button>
      )}
    </div>
  )
}
