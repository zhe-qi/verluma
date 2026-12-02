import { Main } from '@/components/layout/main'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import {
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationFirst,
  PaginationItem,
  PaginationLast,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
} from '@/components/ui/pagination'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Skeleton } from '@/components/ui/skeleton'
import { useLayout } from '@/context/layout-provider'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { type UseQueryResult } from '@tanstack/react-query'
import { AlertCircle, Inbox, ListFilter, RefreshCw, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'

import { type OffsetPaginationMeta } from '@verluma/contract/pagination'

export type ListPaginationState = Pick<OffsetPaginationMeta, 'page' | 'pageSize' | 'total'> & {
  readonly onPageChange: (nextPage: number) => void
  readonly onPageSizeChange?: (nextPageSize: number) => void
}

interface ListFilterChip {
  readonly key: string
  readonly label: string
  readonly onRemove: () => void
}

const PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const

/** 后台刷新时继续展示已有行，空态由页面实际显示的行数决定。 */
export function getListQueryState(
  query: Pick<UseQueryResult, 'isLoading' | 'isFetching' | 'isError' | 'refetch'>,
  itemCount: number,
) {
  return {
    isLoading: query.isLoading,
    isRefreshing: query.isFetching && !query.isLoading,
    isError: query.isError,
    onRetry: () => void query.refetch(),
    isEmpty: !query.isLoading && itemCount === 0,
  }
}

/**
 * 将 oRPC 列表响应的 `pagination` 元数据收敛为 `ListPageShell` 分页入参：
 * - `pagination` 尚未加载（`undefined`）时返回 `undefined`，保留骨架的判空语义；
 * - 当前页码由列表页本地状态 `page` 提供，避免与后端元数据产生双源。
 */
export function toPaginationState(
  pagination: Pick<OffsetPaginationMeta, 'pageSize' | 'total'> | undefined,
  page: number,
  onPageChange: (nextPage: number) => void,
  onPageSizeChange?: (nextPageSize: number) => void,
): ListPaginationState | undefined {
  if (!pagination) {
    return undefined
  }
  return {
    page,
    pageSize: pagination.pageSize,
    total: pagination.total,
    onPageChange,
    onPageSizeChange,
  }
}

type PageItem = number | 'ellipsis'

/**
 * 生成页码序列：总页数较少时全量展示，较多时以「首尾页 + 当前页邻域」配合省略号收口。
 */
function buildPageItems(current: number, totalPages: number): PageItem[] {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, index) => index + 1)
  }
  const items: PageItem[] = [1]
  const start = Math.max(2, current - 1)
  const end = Math.min(totalPages - 1, current + 1)
  if (start > 2) {
    items.push('ellipsis')
  }
  for (let page = start; page <= end; page += 1) {
    items.push(page)
  }
  if (end < totalPages - 1) {
    items.push('ellipsis')
  }
  items.push(totalPages)
  return items
}

// 行数与默认每页 10 条对齐，并预留底部分页高度，保证骨架到真实内容切换时卡片不跳动
const SKELETON_ROWS = 10

function TableSkeleton() {
  return (
    <div data-testid="list-skeleton" role="status" aria-label={m.list_loading()}>
      <div className="bg-muted/40 flex h-10 items-center gap-6 border-b px-4">
        <Skeleton className="h-3 w-24" />
        <Skeleton className="hidden h-3 w-32 sm:block" />
        <Skeleton className="hidden h-3 w-20 sm:block" />
        <Skeleton className="ms-auto h-3 w-16" />
      </div>
      {Array.from({ length: SKELETON_ROWS }, (_, index) => (
        <div key={index} className="flex h-12 items-center gap-6 border-b px-4 last:border-0">
          <Skeleton className="h-3.5 w-28" />
          <Skeleton className="h-3.5 w-40" />
          <Skeleton className="hidden h-3.5 w-24 sm:block" />
          <Skeleton className="hidden h-3.5 w-20 sm:block" />
          <Skeleton className="ms-auto h-3.5 w-16" />
        </div>
      ))}
      <div className="flex h-[57px] items-center justify-between gap-4 px-4">
        <Skeleton className="h-3 w-40" />
        <Skeleton className="h-7 w-56" />
      </div>
    </div>
  )
}

interface ListPageShellProps {
  readonly actions?: ReactNode
  readonly filters?: ReactNode
  readonly filterPanel?: ReactNode
  readonly filterCount?: number
  readonly filterChips?: readonly ListFilterChip[]
  readonly onResetFilters?: () => void
  readonly isLoading?: boolean
  readonly isRefreshing?: boolean
  readonly isError?: boolean
  readonly errorMessage?: string
  readonly onRetry?: () => void
  readonly isEmpty?: boolean
  readonly emptyTitle?: string
  readonly emptyDescription?: string
  readonly pagination?: ListPaginationState
  readonly children: ReactNode
}

/**
 * 列表页骨架：搜索与常用筛选、进阶筛选弹层、已选条件 chips、表格与分页同处一张卡片，
 * 筛选条件增长时通过「筛选」弹层与 chips 收口，避免挤压表格横向空间。
 */
export function ListPageShell({
  actions,
  filters,
  filterPanel,
  filterCount = 0,
  filterChips,
  onResetFilters,
  isLoading = false,
  isRefreshing = false,
  isError = false,
  errorMessage = m.list_error_message(),
  onRetry,
  isEmpty = false,
  emptyTitle = m.list_empty_title(),
  emptyDescription = m.list_empty_description(),
  pagination,
  children,
}: ListPageShellProps) {
  const { tableScrollMode } = useLayout()
  const isCardScroll = tableScrollMode === 'card'
  const [filterPanelOpen, setFilterPanelOpen] = useState(false)

  const hasToolbar = Boolean(filters || actions || filterPanel)
  const totalPages = pagination
    ? Math.max(1, Math.ceil(pagination.total / Math.max(1, pagination.pageSize)))
    : 1
  const pageItems = pagination ? buildPageItems(pagination.page, totalPages) : []
  const rangeStart =
    pagination && pagination.total > 0 ? (pagination.page - 1) * pagination.pageSize + 1 : 0
  const rangeEnd = pagination
    ? Math.min(pagination.total, pagination.page * pagination.pageSize)
    : 0
  const showFooter = Boolean(pagination && pagination.total > 0 && !isLoading && !isError)
  const hasChips = Boolean(filterChips && filterChips.length > 0)

  return (
    <>
      <Main
        fluid
        fixed={isCardScroll}
        className={cn('flex flex-1 flex-col gap-4', isCardScroll && 'min-h-0')}
      >
        <div
          className={cn(
            'border-border bg-card overflow-hidden rounded-xl border',
            // 卡片滚动：卡片撑满内容区高度，表格在卡片内部滚动，分页固定在卡片底部
            isCardScroll && 'flex min-h-0 flex-1 flex-col',
          )}
        >
          {hasToolbar ? (
            <div className={cn('flex flex-col gap-3 px-4 py-3', isCardScroll && 'shrink-0')}>
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  {filters}
                  {filterPanel ? (
                    <Popover open={filterPanelOpen} onOpenChange={setFilterPanelOpen}>
                      <PopoverTrigger
                        render={<Button type="button" variant="outline" />}
                        title={m.filter_open_advanced()}
                      >
                        <ListFilter className="size-4" />
                        {m.filter_label()}
                        {filterCount > 0 ? (
                          <span className="bg-foreground text-background inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold tabular-nums">
                            {filterCount}
                          </span>
                        ) : null}
                      </PopoverTrigger>
                      <PopoverContent align="start" className="w-[min(90vw,20rem)]">
                        <div className="border-border flex items-center justify-between border-b pb-2.5">
                          <p className="text-sm font-medium">{m.filter_conditions()}</p>
                          <span className="text-muted-foreground text-xs">
                            {m.filter_applies_immediately()}
                          </span>
                        </div>
                        <div className="space-y-3">{filterPanel}</div>
                        <div className="border-border flex items-center justify-between border-t pt-2.5">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={!onResetFilters || filterCount === 0}
                            onClick={onResetFilters}
                          >
                            {m.filter_clear()}
                          </Button>
                          <Button type="button" size="sm" onClick={() => setFilterPanelOpen(false)}>
                            {m.filter_done()}
                          </Button>
                        </div>
                      </PopoverContent>
                    </Popover>
                  ) : null}
                </div>
                {actions ? (
                  <div className="flex flex-wrap items-center gap-2">{actions}</div>
                ) : null}
              </div>

              {hasChips ? (
                <div className="border-border flex flex-wrap items-center gap-1.5 border-t pt-2.5">
                  <span className="text-muted-foreground me-1 text-xs">{m.filter_selected()}</span>
                  {filterChips?.map((chip) => (
                    <button
                      key={chip.key}
                      type="button"
                      onClick={chip.onRemove}
                      aria-label={m.filter_remove_named({ label: chip.label })}
                      className="border-border bg-muted/50 text-foreground hover:bg-muted focus-visible:border-ring focus-visible:ring-ring/50 inline-flex h-6 items-center gap-1 rounded-full border ps-2.5 pe-1.5 text-xs font-medium transition-colors outline-none focus-visible:ring-3"
                    >
                      {chip.label}
                      <X className="text-muted-foreground size-3" />
                    </button>
                  ))}
                  {onResetFilters ? (
                    <Button
                      type="button"
                      variant="link"
                      size="xs"
                      className="text-muted-foreground h-6 px-1"
                      onClick={onResetFilters}
                    >
                      {m.filter_clear_all()}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          <div
            className={cn(
              hasToolbar && 'border-border border-t',
              // 卡片滚动：仅数据区滚动，工具栏与分页保持固定
              isCardScroll && 'min-h-0 flex-1 overflow-auto',
            )}
          >
            {isLoading ? (
              <TableSkeleton />
            ) : isError ? (
              <div className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center">
                <div className="border-destructive/30 bg-destructive/10 text-destructive flex size-10 items-center justify-center rounded-full border">
                  <AlertCircle className="size-5" />
                </div>
                <div className="space-y-1">
                  <p className="text-foreground text-sm font-medium">{m.list_load_failed()}</p>
                  <p className="text-muted-foreground text-xs">{errorMessage}</p>
                </div>
                {onRetry && (
                  <Button variant="outline" size="sm" onClick={onRetry}>
                    <RefreshCw className="size-3.5" />
                    {m.list_reload()}
                  </Button>
                )}
              </div>
            ) : isEmpty ? (
              <Empty className={cn('py-16', isCardScroll && 'min-h-full')}>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Inbox />
                  </EmptyMedia>
                  <EmptyTitle>{emptyTitle}</EmptyTitle>
                  <EmptyDescription>{emptyDescription}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div
                aria-busy={isRefreshing || undefined}
                className={cn(
                  // 保留上一次数据并轻量降透明度；延迟 300ms 生效，快速请求不会产生闪烁
                  isRefreshing &&
                    'pointer-events-none opacity-60 transition-opacity duration-200 delay-300',
                )}
              >
                {children}
              </div>
            )}
          </div>

          {showFooter && pagination ? (
            <div
              className={cn(
                'flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between',
                isCardScroll && 'border-border shrink-0 border-t',
              )}
            >
              <div className="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
                <span className="tabular-nums">
                  {m.list_pagination_total({ total: pagination.total })}
                </span>
                <span className="tabular-nums">
                  {m.list_pagination_range({ start: rangeStart, end: rangeEnd })}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-3 sm:justify-end">
                {pagination.onPageSizeChange ? (
                  <div className="text-muted-foreground flex items-center gap-2 text-xs">
                    <span>{m.list_pagination_per_page()}</span>
                    <Combobox
                      value={String(pagination.pageSize)}
                      onValueChange={(nextValue) => {
                        pagination.onPageSizeChange?.(Number(nextValue))
                      }}
                      options={PAGE_SIZE_OPTIONS.map((size) => ({
                        value: String(size),
                        label: String(size),
                      }))}
                      size="sm"
                      className="w-[4.25rem]"
                      aria-label={m.list_pagination_page_size()}
                      emptyMessage={m.list_pagination_page_size_empty()}
                    />
                    <span>{m.list_pagination_rows_unit()}</span>
                  </div>
                ) : null}

                <Pagination className="mx-0 w-auto justify-start sm:justify-end">
                  <PaginationContent>
                    <PaginationItem>
                      <PaginationFirst
                        disabled={pagination.page <= 1}
                        onClick={() => pagination.onPageChange(1)}
                        className="hidden sm:inline-flex"
                      />
                    </PaginationItem>
                    <PaginationItem>
                      <PaginationPrevious
                        disabled={pagination.page <= 1}
                        onClick={() => pagination.onPageChange(pagination.page - 1)}
                      />
                    </PaginationItem>
                    {pageItems.map((item, index) =>
                      typeof item === 'number' ? (
                        <PaginationItem key={`page-${item}`}>
                          <PaginationLink
                            isActive={item === pagination.page}
                            aria-label={m.list_pagination_page_named({ page: item })}
                            onClick={() => pagination.onPageChange(item)}
                          >
                            {item}
                          </PaginationLink>
                        </PaginationItem>
                      ) : (
                        <PaginationItem key={`ellipsis-${index}`}>
                          <PaginationEllipsis />
                        </PaginationItem>
                      ),
                    )}
                    <PaginationItem>
                      <PaginationNext
                        disabled={pagination.page >= totalPages}
                        onClick={() => pagination.onPageChange(pagination.page + 1)}
                      />
                    </PaginationItem>
                    <PaginationItem>
                      <PaginationLast
                        disabled={pagination.page >= totalPages}
                        onClick={() => pagination.onPageChange(totalPages)}
                        className="hidden sm:inline-flex"
                      />
                    </PaginationItem>
                  </PaginationContent>
                </Pagination>
              </div>
            </div>
          ) : null}
        </div>
      </Main>
    </>
  )
}
