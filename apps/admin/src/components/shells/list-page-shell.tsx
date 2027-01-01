import { AiListSearch } from '@/app/modules/ai.gen'
import { beginRouteProgress, endRouteProgress } from '@/app/routing/route-progress'
import { canUseOptionalAction } from '@/components/can'
import { Main } from '@/components/layout/main'
import { ListEmptyState, type ListIllustration } from '@/components/list-empty-state'
import { ListTableDisplayControl } from '@/components/shells/list-table-display'
import {
  ResponsiveListToolbar,
  type ResponsiveListToolbarOptions,
} from '@/components/shells/responsive-list-toolbar'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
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
import type { AiListSearchProps } from '@/config/ai-search'
import { useLayout } from '@/context/layout-provider'
import { useListScroll } from '@/hooks/use-list-scroll'
import { type ListTableDisplay } from '@/hooks/use-list-table'
import { getRequestErrorStatus, isTransientRequestError } from '@/lib/error-handler'
import { DEFAULT_PIN_TABLE_ACTIONS, type TableDensity } from '@/lib/table-display'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore, type AiTableTarget } from '@/stores/ai-assistant-store'
import { useAuthStore } from '@/stores/auth-store'
import { type UseQueryResult } from '@tanstack/react-query'
import { ChevronDownIcon, ListFilter, RefreshCw, Sparkles, X } from 'lucide-react'
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import { DEFAULT_PAGE_SIZE, type OffsetPaginationMeta } from '@verluma/contract/pagination'

export interface ListPaginationState {
  readonly page: number
  readonly pageSize: number
  /** 首屏数据尚未返回时为 `undefined`，卡片铺满模式下用于展示禁用的分页占位栏。 */
  readonly total: number | undefined
  readonly onPageChange: (nextPage: number) => void
  readonly onPageSizeChange?: (nextPageSize: number) => void
}

interface ListFilterChip {
  readonly key: string
  readonly label: string
  readonly onRemove: () => void
}

const PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const

interface ListLoadingState {
  readonly sizing?: Pick<ListTableDisplay, 'columnWidths' | 'setColumnWidth'>
  readonly isLoading: boolean
  readonly isCardScroll: boolean
  readonly tableDensity: TableDensity
  readonly pinActions: boolean
}

const DEFAULT_LIST_LOADING_STATE: ListLoadingState = {
  isLoading: false,
  isCardScroll: false,
  tableDensity: 'standard',
  pinActions: DEFAULT_PIN_TABLE_ACTIONS,
}

const ListLoadingContext = createContext<ListLoadingState>(DEFAULT_LIST_LOADING_STATE)

export function useListLoading(): ListLoadingState {
  return useContext(ListLoadingContext)
}

/** 贴合表头底边的极细微光进度条，用于列表首屏数据与 chunk 加载态。 */
export function TableLoadingIndicator() {
  return (
    <div
      role="status"
      aria-label={m.list_loading()}
      className="table-loading-track relative h-0.5 w-full overflow-hidden"
    >
      <div className="table-loading-shimmer h-full w-2/5" />
    </div>
  )
}

/** 后台刷新时继续展示已有行，空态由页面实际显示的行数决定。 */
export function getListQueryState(
  query: Pick<
    UseQueryResult,
    'isLoading' | 'isFetching' | 'isPlaceholderData' | 'isError' | 'error' | 'refetch'
  >,
  itemCount: number,
) {
  // 仅保留同一查询的普通刷新失败结果。鉴权错误和未知错误仍隐藏旧数据。
  const status = query.isError ? getRequestErrorStatus(query.error) : undefined
  const refreshFailed =
    query.isError &&
    itemCount > 0 &&
    !query.isPlaceholderData &&
    (status === 400 || status === 429 || status === 500 || isTransientRequestError(query.error))
  const isLoading = query.isLoading || (query.isPlaceholderData && itemCount === 0)
  return {
    isLoading,
    isPlaceholderData: query.isPlaceholderData,
    isRefreshing: query.isFetching && !isLoading,
    refreshFailed,
    isError: query.isError && !refreshFailed,
    onRetry: () => void query.refetch(),
    isEmpty: !isLoading && itemCount === 0,
  }
}

/**
 * 将 oRPC 列表响应的 `pagination` 元数据收敛为 `ListPageShell` 分页入参：
 * - `pagination` 尚未加载（`undefined`）时仍返回 `total: undefined` 的待就绪分页对象，
 *   让卡片铺满模式在首屏加载期间即可固定渲染底部分页栏，避免数据返回后底边跳动；
 * - 当前页码由列表页本地状态 `page` 提供，避免与后端元数据产生双源。
 */
export function toPaginationState(
  pagination: Pick<OffsetPaginationMeta, 'pageSize' | 'total'> | undefined,
  control: {
    readonly page: number
    readonly setPage: (nextPage: number) => void
    readonly handlePageSizeChange?: (nextPageSize: number) => void
  },
): ListPaginationState {
  return {
    page: control.page,
    pageSize: pagination?.pageSize ?? DEFAULT_PAGE_SIZE,
    total: pagination?.total,
    onPageChange: control.setPage,
    onPageSizeChange: control.handlePageSizeChange,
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

interface ListPaginationBarProps {
  readonly isCardScroll: boolean
  readonly pagination: Pick<
    ListPaginationState,
    'page' | 'pageSize' | 'total' | 'onPageChange' | 'onPageSizeChange'
  >
  readonly pending?: boolean
}

/**
 * 列表分页栏在首屏请求期间保留占位。窄卡片仅在数据有多页时显示翻页控件。
 */
export function ListPaginationBar({
  isCardScroll,
  pagination,
  pending = false,
}: ListPaginationBarProps) {
  const total = pagination.total ?? 0
  const totalPages = pending ? 1 : Math.max(1, Math.ceil(total / Math.max(1, pagination.pageSize)))
  const pageItems: PageItem[] = pending ? [1] : buildPageItems(pagination.page, totalPages)
  const rangeStart = !pending && total > 0 ? (pagination.page - 1) * pagination.pageSize + 1 : 0
  const rangeEnd = !pending ? Math.min(total, pagination.page * pagination.pageSize) : 0

  return (
    <div
      className={cn(
        '@container/pagination',
        isCardScroll && 'border-border shrink-0 border-t',
        pending && 'pointer-events-none select-none',
      )}
      aria-disabled={pending || undefined}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3">
        <div
          className={cn(
            'text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-2 text-xs @3xl/pagination:mr-auto',
            pending && 'opacity-60',
          )}
        >
          <span className="tabular-nums">
            {m.list_pagination_total({ total: pending ? '—' : total })}
          </span>
          {!pending ? (
            <span className="hidden tabular-nums @3xl/pagination:inline">
              {m.list_pagination_range({ start: rangeStart, end: rangeEnd })}
            </span>
          ) : null}
        </div>

        {pagination.onPageSizeChange ? (
          <div
            className={cn(
              'text-muted-foreground flex items-center gap-2 text-xs',
              pending && 'opacity-60',
            )}
          >
            <span>{m.list_pagination_per_page()}</span>
            {pending ? (
              <button
                type="button"
                disabled
                aria-label={m.list_pagination_page_size()}
                className="border-input dark:bg-input/30 flex h-7 w-[4.25rem] items-center justify-between gap-1.5 rounded-[min(var(--radius-md),10px)] border bg-transparent py-2 ps-2.5 pe-2 text-sm whitespace-nowrap tabular-nums select-none disabled:cursor-not-allowed disabled:opacity-50 @max-3xl/pagination:h-9"
              >
                <span className="line-clamp-1 flex-1 text-start">{pagination.pageSize}</span>
                <ChevronDownIcon className="text-muted-foreground size-4 shrink-0" />
              </button>
            ) : (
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
                className="w-[4.25rem] tabular-nums @max-3xl/pagination:data-[size=sm]:h-9"
                aria-label={m.list_pagination_page_size()}
                emptyMessage={m.list_pagination_page_size_empty()}
              />
            )}
            <span>{m.list_pagination_rows_unit()}</span>
          </div>
        ) : null}

        <Pagination
          className={cn(
            'mx-0 basis-full @3xl/pagination:w-auto @3xl/pagination:basis-auto',
            totalPages === 1 && 'hidden @3xl/pagination:flex',
            pending && 'opacity-60',
          )}
        >
          <PaginationContent>
            <PaginationItem className="hidden @3xl/pagination:list-item">
              <PaginationFirst
                disabled={pending || pagination.page <= 1}
                onClick={() => pagination.onPageChange(1)}
              />
            </PaginationItem>
            <PaginationItem>
              <PaginationPrevious
                className="@max-3xl/pagination:size-10 @max-3xl/pagination:[&>span]:sr-only"
                disabled={pending || pagination.page <= 1}
                onClick={() => pagination.onPageChange(pagination.page - 1)}
              />
            </PaginationItem>
            <PaginationItem
              className="px-2 text-sm tabular-nums @3xl/pagination:hidden"
              aria-current="page"
            >
              {m.list_pagination_page_position({ page: pagination.page, totalPages })}
            </PaginationItem>
            {pageItems.map((item, index) =>
              typeof item === 'number' ? (
                <PaginationItem key={`page-${item}`} className="hidden @3xl/pagination:list-item">
                  <PaginationLink
                    className="tabular-nums"
                    isActive={item === pagination.page}
                    disabled={pending}
                    aria-label={m.list_pagination_page_named({ page: item })}
                    onClick={() => pagination.onPageChange(item)}
                  >
                    {item}
                  </PaginationLink>
                </PaginationItem>
              ) : (
                <PaginationItem
                  key={`ellipsis-${index}`}
                  className="hidden @3xl/pagination:list-item"
                >
                  <PaginationEllipsis />
                </PaginationItem>
              ),
            )}
            <PaginationItem>
              <PaginationNext
                className="@max-3xl/pagination:size-10 @max-3xl/pagination:[&>span]:sr-only"
                disabled={pending || pagination.page >= totalPages}
                onClick={() => pagination.onPageChange(pagination.page + 1)}
              />
            </PaginationItem>
            <PaginationItem className="hidden @3xl/pagination:list-item">
              <PaginationLast
                disabled={pending || pagination.page >= totalPages}
                onClick={() => pagination.onPageChange(totalPages)}
              />
            </PaginationItem>
          </PaginationContent>
        </Pagination>
      </div>
    </div>
  )
}

interface ListPageShellProps {
  readonly aiSearch?: AiListSearchProps
  readonly actions?: ReactNode
  readonly tableDisplay?: ListTableDisplay
  readonly savedViews?: ReactNode
  readonly responsiveToolbar?: ResponsiveListToolbarOptions
  readonly filters?: ReactNode
  readonly filterPanel?: ReactNode
  readonly filterCount?: number
  readonly filterChips?: readonly ListFilterChip[]
  readonly onResetFilters?: () => void
  readonly isLoading?: boolean
  readonly isPlaceholderData?: boolean
  readonly refreshFailed?: boolean
  readonly isRefreshing?: boolean
  readonly isError?: boolean
  readonly errorMessage?: string
  readonly onRetry?: () => void
  readonly isEmpty?: boolean
  readonly onClearSearch?: () => void
  readonly emptyAction?: ReactNode
  readonly emptyTitle?: string
  readonly emptyIllustration?: ListIllustration
  readonly selectionActions?: ReactNode
  readonly pagination?: ListPaginationState
  /** 游标列表不推算总数。沿用相同的滚动复位和分页栏位置。 */
  readonly cursorPagination?: {
    readonly page: number
    readonly pageSize: number
    readonly controls: ReactNode
  }
  readonly children: ReactNode
}

/**
 * 列表页骨架：搜索与常用筛选、进阶筛选弹层、已选条件 chips、表格与分页同处一张卡片，
 * 筛选条件增长时通过「筛选」弹层与 chips 收口，避免挤压表格横向空间。
 */
export function ListPageShell({
  aiSearch,
  actions,
  tableDisplay,
  savedViews,
  responsiveToolbar,
  filters,
  filterPanel,
  filterCount = 0,
  filterChips,
  onResetFilters,
  isLoading = false,
  isPlaceholderData = false,
  refreshFailed = false,
  isRefreshing = false,
  isError = false,
  errorMessage = m.list_load_failed(),
  onRetry,
  isEmpty = false,
  onClearSearch,
  emptyAction,
  emptyTitle = m.list_empty_title(),
  emptyIllustration,
  selectionActions,
  pagination,
  cursorPagination,
  children,
}: ListPageShellProps) {
  const { tableScrollMode, pinTableActions, showTableAi } = useLayout()
  const isCardScroll = tableScrollMode === 'card'
  const currentPage = pagination ?? cursorPagination
  const listRows = useListScroll(isCardScroll, currentPage?.page, currentPage?.pageSize)
  // 只用已完成的当前查询纠正空页，避免翻页占位数据或刷新失败把用户带回旧页。
  const lastPage =
    pagination?.total === undefined
      ? undefined
      : Math.max(1, Math.ceil(pagination.total / pagination.pageSize))
  const outOfRange = pagination && lastPage !== undefined && pagination.page > lastPage
  useEffect(() => {
    if (outOfRange && isEmpty && !isLoading && !isRefreshing && !isError) {
      pagination.onPageChange(lastPage)
    }
  }, [outOfRange, isEmpty, isLoading, isRefreshing, isError, pagination, lastPage])

  const [filterPanelOpen, setFilterPanelOpen] = useState(false)
  const user = useAuthStore((state) => state.auth.user)
  const tableAssistantId = useId()
  const tableAssistantHost = useRef<HTMLDivElement>(null)
  const canShowTableAssistant =
    Boolean(tableDisplay) && showTableAi && canUseOptionalAction(user, 'ai:use')
  const isTableAssistantOpen = useAiAssistantStore(
    (state) => state.tableTarget?.element.id === tableAssistantId,
  )

  useLayoutEffect(() => {
    const host = tableAssistantHost.current
    if (canShowTableAssistant && host) {
      // 隐藏缓存标签页也会清理布局副作用，只关闭当前表格持有的面板。
      return () => {
        const store = useAiAssistantStore.getState()
        if (store.tableTarget?.element === host) {
          store.setOpen(false)
        }
      }
    }
  }, [canShowTableAssistant])

  useLayoutEffect(() => {
    const host = tableAssistantHost.current
    const rows = host?.previousElementSibling
    if (
      isTableAssistantOpen &&
      !isCardScroll &&
      host &&
      rows &&
      host.getBoundingClientRect().top > rows.getBoundingClientRect().top + 1
    ) {
      // 窄卡片中助手排在数据下方，打开时让面板进入可见区域。
      host.scrollIntoView({ block: 'nearest' })
    }
  }, [isCardScroll, isTableAssistantOpen])

  // 首屏无数据加载期接入顶部导航进度条，与路由 chunk 加载无缝衔接；
  // 切换标签页（React 19 <Activity mode="hidden">）时自动清理计数。
  useEffect(() => {
    if (!isLoading) {
      return
    }
    beginRouteProgress()
    return () => endRouteProgress()
  }, [isLoading])

  const displayControl = tableDisplay ? (
    canShowTableAssistant ? (
      <div className="inline-flex shrink-0 items-center gap-2">
        <ListTableDisplayControl display={tableDisplay} savedViews={savedViews} />
        <Button
          type="button"
          variant="outline"
          size="icon-lg"
          aria-label={m.ai_open()}
          title={m.ai_open()}
          aria-expanded={isTableAssistantOpen}
          aria-controls={tableAssistantId}
          className="aria-expanded:bg-accent aria-expanded:text-accent-foreground"
          onClick={(event) => {
            const store = useAiAssistantStore.getState()
            const element = tableAssistantHost.current
            if (isTableAssistantOpen) {
              store.setOpen(false)
            } else if (element) {
              const target: AiTableTarget = { element, trigger: event.currentTarget }
              store.showInTable(target)
            }
          }}
        >
          <Sparkles aria-hidden />
        </Button>
      </div>
    ) : (
      <ListTableDisplayControl display={tableDisplay} savedViews={savedViews} />
    )
  ) : null
  const hasToolbar = Boolean(
    responsiveToolbar || filters || actions || filterPanel || displayControl,
  )
  const showSelectionActions =
    !isPlaceholderData && Boolean(selectionActions) && !isLoading && !isEmpty && !isError
  const showLoadingFooter = Boolean(isLoading && isCardScroll && pagination)
  const showFooter = Boolean(
    pagination &&
    pagination.total !== undefined &&
    pagination.total > 0 &&
    !outOfRange &&
    !isLoading &&
    !isError,
  )
  const hasChips = Boolean(filterChips && filterChips.length > 0)
  const hasContextFooter = hasChips || showSelectionActions || refreshFailed
  const hasStickyFooter = hasContextFooter && !isCardScroll
  const paginationBar =
    pagination && (showLoadingFooter || showFooter) ? (
      <ListPaginationBar
        isCardScroll={isCardScroll}
        pagination={pagination}
        pending={showLoadingFooter}
      />
    ) : (
      cursorPagination?.controls
    )

  const filterControl = filterPanel ? (
    <Popover open={filterPanelOpen} onOpenChange={setFilterPanelOpen}>
      <PopoverTrigger
        render={<Button type="button" variant="outline" size="lg" />}
        title={m.filter_open_advanced()}
      >
        <ListFilter className="size-4" />
        <span className="@max-[20rem]/list-controls:sr-only">{m.filter_label()}</span>
        {filterCount > 0 ? (
          <span className="bg-foreground text-background inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[0.625rem] font-semibold tabular-nums">
            {filterCount}
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(90vw,20rem)]">
        <div className="border-border flex items-center justify-between border-b pb-2.5">
          <p className="text-sm font-medium">{m.filter_conditions()}</p>
          <span className="text-muted-foreground text-xs">{m.filter_applies_immediately()}</span>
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
  ) : null

  return (
    <>
      {aiSearch && <AiListSearch {...aiSearch} />}
      <Main
        fluid
        fixed={isCardScroll}
        className={cn('flex flex-1 flex-col gap-4', isCardScroll && 'min-h-0')}
      >
        <div
          className={cn(
            'border-border bg-card rounded-xl border',
            // 整页滚动时只裁剪卡片圆角，让底栏相对页面视口吸附。
            hasStickyFooter ? 'overflow-clip' : 'overflow-hidden',
            // 卡片滚动：卡片撑满内容区高度，表格在卡片内部滚动，分页固定在卡片底部
            isCardScroll && 'flex min-h-0 flex-1 flex-col',
            isTableAssistantOpen && '@container/list-card',
          )}
        >
          {hasToolbar ? (
            <div className={cn('px-4 py-3', isCardScroll && 'shrink-0')}>
              {responsiveToolbar ? (
                <ResponsiveListToolbar
                  {...responsiveToolbar}
                  filters={filterControl}
                  display={displayControl}
                  actions={actions}
                />
              ) : (
                <div className="list-toolbar" data-slot="list-toolbar">
                  <div className="list-toolbar-filters">{filters}</div>
                  {filterControl || displayControl || actions ? (
                    <div className="list-toolbar-actions">
                      {filterControl}
                      {displayControl}
                      {actions}
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          ) : null}

          <div
            data-slot="list-table-content"
            className={cn(
              hasToolbar && 'border-border border-t',
              isCardScroll && 'min-h-0 flex-1',
              isCardScroll && !isTableAssistantOpen && 'flex flex-col',
              isTableAssistantOpen &&
                'grid @2xl/list-card:grid-cols-[minmax(0,1fr)_clamp(20rem,42cqw,32rem)]',
              isCardScroll &&
                isTableAssistantOpen &&
                'grid-rows-[minmax(0,2fr)_minmax(0,3fr)] @2xl/list-card:grid-rows-[minmax(0,1fr)]',
            )}
          >
            <div
              ref={listRows}
              data-slot="list-table-rows"
              className={cn(
                'min-w-0',
                // 卡片滚动：数据与助手各自滚动，工具栏与分页保持固定。
                isCardScroll && 'min-h-0 flex-1 overflow-auto',
                isCardScroll && isEmpty && !isError && 'flex flex-col',
              )}
            >
              {isError ? (
                <ListEmptyState
                  className={cn('gap-1 py-16', isCardScroll && 'min-h-full')}
                  illustration="interrupted"
                  title={errorMessage}
                >
                  {onRetry && (
                    <Button
                      variant="link"
                      className="text-muted-foreground hover:text-foreground focus-visible:text-foreground h-10 gap-1.5 border-0 px-4 text-[0.8125rem] font-normal transition-colors hover:no-underline"
                      onClick={onRetry}
                    >
                      <RefreshCw
                        aria-hidden
                        strokeWidth={1.6}
                        className="size-3.5 motion-safe:transition-transform motion-safe:duration-300 motion-safe:group-hover/button:rotate-45"
                      />
                      {m.common_retry()}
                    </Button>
                  )}
                </ListEmptyState>
              ) : (
                <ListLoadingContext
                  value={{
                    isLoading,
                    isCardScroll,
                    sizing: tableDisplay,
                    tableDensity: tableDisplay?.density ?? 'standard',
                    pinActions: tableDisplay?.pinActions ?? pinTableActions,
                  }}
                >
                  <div
                    aria-busy={isLoading || isRefreshing || undefined}
                    inert={refreshFailed || (isPlaceholderData && !isLoading)}
                    className={cn(
                      isPlaceholderData &&
                        !isLoading &&
                        'opacity-60 transition-opacity duration-200 delay-300',
                    )}
                  >
                    {children}
                  </div>
                </ListLoadingContext>
              )}
              {/* 空态独立于横向滚动区，保留原表头并在可见宽度内居中。 */}
              {!isError && isEmpty && (
                <ListEmptyState
                  className="gap-4 py-16"
                  illustration={onClearSearch ? 'search' : emptyIllustration}
                  title={onClearSearch ? m.list_no_match() : emptyTitle}
                >
                  {onClearSearch ? (
                    <Button size="sm" variant="outline" onClick={onClearSearch}>
                      {m.list_clear_search()}
                    </Button>
                  ) : (
                    emptyAction
                  )}
                </ListEmptyState>
              )}
            </div>
            {canShowTableAssistant && (
              <div
                ref={tableAssistantHost}
                id={tableAssistantId}
                hidden={!isTableAssistantOpen}
                className={cn(
                  'border-border min-h-0 min-w-0 overflow-hidden border-t @2xl/list-card:border-s @2xl/list-card:border-t-0',
                  !isCardScroll && 'h-[min(36rem,70dvh)]',
                )}
              />
            )}
          </div>

          {hasContextFooter ? (
            // 底栏按实际高度参与布局，多栏并存或换行时，末行也能滚到整个底栏上方。
            <div
              data-slot="list-context-footer"
              className={cn('shrink-0', hasStickyFooter && 'bg-card sticky bottom-0 z-30')}
            >
              {hasChips ? (
                <div
                  data-slot="list-filter-chips"
                  className="border-border flex flex-wrap items-center gap-1.5 border-t px-4 py-2"
                >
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
              {showSelectionActions ? (
                <div
                  data-slot="list-selection-actions"
                  inert={refreshFailed}
                  className="border-border border-t inert:opacity-60"
                >
                  {selectionActions}
                </div>
              ) : null}
              {refreshFailed && (
                <div
                  role="alert"
                  className="border-border text-muted-foreground flex items-center gap-2 border-t px-4 py-1.5 text-xs"
                >
                  <span>{m.list_refresh_failed()}</span>
                  <Button
                    variant="link"
                    size="xs"
                    className="text-foreground shrink-0 px-0"
                    disabled={isRefreshing}
                    onClick={onRetry}
                  >
                    <RefreshCw
                      className={cn('size-3.5', isRefreshing && 'motion-safe:animate-spin')}
                    />
                    {m.list_reload()}
                  </Button>
                </div>
              )}
              {paginationBar}
            </div>
          ) : (
            paginationBar
          )}
        </div>
      </Main>
    </>
  )
}
