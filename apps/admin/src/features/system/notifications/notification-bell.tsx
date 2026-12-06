import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Skeleton } from '@/components/ui/skeleton'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRouter } from '@tanstack/react-router'
import { Bell, Pin } from 'lucide-react'
import { useRef, useState, type ReactNode, type RefObject } from 'react'
import { toast } from 'sonner'

import { type InboxNoticeItem, type UserNotification } from '@verluma/contract'

import { NOTICE_TYPE_META, NOTIFICATION_CATEGORY_META } from './inbox-meta'
import { NoticeReaderDialog } from './notice-reader-dialog'

type InboxTab = 'messages' | 'notices'

/**
 * 将后端下发的跳转路径规整为管理台实际路由：
 * 导入中心已合并到导出中心页签（`/system/exports?tab=imports`），其余站内路径原样直达。
 */
function resolveActionUrl(actionUrl: string | null): string | null {
  if (!actionUrl || !actionUrl.startsWith('/')) {
    return null
  }
  if (actionUrl === '/system/imports') {
    return '/system/exports?tab=imports'
  }
  return actionUrl
}

interface NotificationBellProps {
  readonly renderTrigger?: (options: {
    anchor: RefObject<HTMLButtonElement | null>
    unreadCount: number
    openInbox: () => void
  }) => ReactNode
}

/**
 * 全局实时消息铃铛：展示未读汇总，切换「站内消息 / 系统公告」双页签，
 * 支持逐条已读、一键全部已读与公告全文阅读。
 */
export function NotificationBell({ renderTrigger }: NotificationBellProps) {
  const user = useAuthStore((state) => state.auth.user)
  const queryClient = useQueryClient()
  const { history } = useRouter()

  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [activeTab, setActiveTab] = useState<InboxTab>('messages')
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [selectedNotice, setSelectedNotice] = useState<InboxNoticeItem | null>(null)
  const [readerOpen, setReaderOpen] = useState(false)

  const isAuthenticated = Boolean(user)

  const summaryQuery = useQuery({
    ...orpc.notifications.unreadSummary.queryOptions(),
    enabled: isAuthenticated,
  })

  const listQuery = useInfiniteQuery({
    ...orpc.notifications.list.infiniteOptions({
      input: (page: number) => ({
        page,
        pageSize: 20,
        unreadOnly: unreadOnly ? true : undefined,
      }),
      initialPageParam: 1,
      getNextPageParam: (lastPage) =>
        lastPage.pagination.page < lastPage.pagination.totalPages
          ? lastPage.pagination.page + 1
          : undefined,
    }),
    enabled: isAuthenticated && open && activeTab === 'messages',
  })

  const noticesQuery = useInfiniteQuery({
    ...orpc.notifications.listNotices.infiniteOptions({
      input: (page: number) => ({ page, pageSize: 20 }),
      initialPageParam: 1,
      getNextPageParam: (lastPage) =>
        lastPage.pagination.page < lastPage.pagination.totalPages
          ? lastPage.pagination.page + 1
          : undefined,
    }),
    enabled: isAuthenticated && open && activeTab === 'notices',
  })

  const totalUnreadCount = summaryQuery.data?.totalUnreadCount ?? 0
  const personalUnreadCount = summaryQuery.data?.personalUnreadCount ?? 0
  const noticeUnreadCount = summaryQuery.data?.noticeUnreadCount ?? 0

  const messages = listQuery.data?.pages.flatMap((page) => page.items) ?? []
  const notices = noticesQuery.data?.pages.flatMap((page) => page.items) ?? []

  const tabs: ReadonlyArray<{
    readonly key: InboxTab
    readonly label: string
    readonly count: number
  }> = [
    { key: 'messages', label: m.inbox_tab_messages(), count: personalUnreadCount },
    { key: 'notices', label: m.inbox_tab_notices(), count: noticeUnreadCount },
  ]

  function invalidatePersonalQueries() {
    void queryClient.invalidateQueries({ queryKey: orpc.notifications.unreadSummary.key() })
    void queryClient.invalidateQueries({ queryKey: orpc.notifications.list.key() })
  }

  function invalidateNoticeQueries() {
    void queryClient.invalidateQueries({ queryKey: orpc.notifications.unreadSummary.key() })
    void queryClient.invalidateQueries({ queryKey: orpc.notifications.listNotices.key() })
    void queryClient.invalidateQueries({ queryKey: orpc.notices.list.key() })
  }

  async function handleMarkAllRead() {
    try {
      await orpcClient.notifications.markAllRead()
      invalidatePersonalQueries()
      toast.success(m.inbox_mark_all_read_toast())
    } catch (error) {
      applyServerError(error)
    }
  }

  async function handleNotificationClick(item: UserNotification) {
    const targetUrl = resolveActionUrl(item.actionUrl)
    if (item.readAt === null) {
      try {
        await orpcClient.notifications.markRead({ id: item.id })
        invalidatePersonalQueries()
      } catch (error) {
        applyServerError(error)
      }
    }
    if (targetUrl) {
      setOpen(false)
      history.push(targetUrl)
    }
  }

  async function handleNoticeClick(item: InboxNoticeItem) {
    setSelectedNotice(item)
    setReaderOpen(true)
    if (!item.isRead) {
      try {
        await orpcClient.notifications.markNoticeRead({ noticeId: item.id })
        invalidateNoticeQueries()
      } catch (error) {
        applyServerError(error)
      }
    }
  }

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        {renderTrigger ? (
          renderTrigger({ anchor, unreadCount: totalUnreadCount, openInbox: () => setOpen(true) })
        ) : (
          <PopoverTrigger
            render={
              <Button type="button" variant="ghost" size="icon" className="relative rounded-full" />
            }
            title={m.inbox_center()}
          >
            <Bell className="size-[1.2rem]" />
            <span className="sr-only">{m.inbox_center()}</span>
            {totalUnreadCount > 0 ? (
              <span className="bg-destructive text-destructive-foreground absolute -end-0.5 -top-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[0.625rem] font-semibold tabular-nums">
                {totalUnreadCount > 99 ? '99+' : totalUnreadCount}
              </span>
            ) : null}
          </PopoverTrigger>
        )}

        <PopoverContent
          anchor={renderTrigger ? anchor : undefined}
          finalFocus={renderTrigger ? anchor : undefined}
          align="end"
          className="w-[min(92vw,24rem)] gap-0 p-0"
        >
          <div className="border-border border-b px-3 py-2.5">
            <p className="text-sm font-medium">{m.inbox_center()}</p>
          </div>

          <div className="border-border border-b p-2">
            <div
              role="tablist"
              aria-label={m.inbox_tabs_aria()}
              className="border-border bg-muted flex items-center gap-1 rounded-lg border p-1"
            >
              {tabs.map((tab) => {
                const isActive = activeTab === tab.key
                return (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => setActiveTab(tab.key)}
                    className={cn(
                      'focus-visible:outline-ring flex min-h-7 flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1 text-xs transition-colors outline-none focus-visible:outline-2 focus-visible:outline-offset-2',
                      isActive
                        ? 'bg-primary text-primary-foreground font-semibold'
                        : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground font-medium',
                    )}
                  >
                    {tab.label}
                    {tab.count > 0 ? (
                      <span className="bg-destructive text-destructive-foreground inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[0.625rem] font-semibold tabular-nums">
                        {tab.count > 99 ? '99+' : tab.count}
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          </div>

          {activeTab === 'messages' ? (
            <>
              <div className="border-border flex items-center justify-between gap-2 border-b px-3 py-2">
                <label className="text-muted-foreground flex items-center gap-1.5 text-xs">
                  <Checkbox
                    checked={unreadOnly}
                    onCheckedChange={(checked) => setUnreadOnly(checked)}
                  />
                  {m.inbox_unread_only()}
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={personalUnreadCount === 0}
                  onClick={() => void handleMarkAllRead()}
                >
                  {m.inbox_mark_all_read()}
                </Button>
              </div>

              <div className="flex max-h-96 flex-col gap-1 overflow-y-auto p-1">
                {listQuery.isLoading ? (
                  <div className="space-y-2 p-1">
                    <Skeleton className="h-16 w-full" />
                    <Skeleton className="h-16 w-full" />
                    <Skeleton className="h-16 w-full" />
                  </div>
                ) : messages.length === 0 ? (
                  <div className="text-muted-foreground flex flex-col items-center gap-1 px-4 py-10 text-center">
                    <Bell className="size-6 opacity-40" />
                    <p className="text-sm">
                      {unreadOnly ? m.inbox_empty_unread() : m.inbox_empty_messages()}
                    </p>
                  </div>
                ) : (
                  messages.map((item) => {
                    const meta = NOTIFICATION_CATEGORY_META[item.category]
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => void handleNotificationClick(item)}
                        className={cn(
                          'hover:bg-muted/60 w-full rounded-md px-2.5 py-2 text-left transition-colors',
                          item.readAt === null && 'bg-primary/5',
                        )}
                      >
                        <div className="flex items-start gap-2">
                          <span
                            className={cn(
                              'mt-1.5 size-2 shrink-0 rounded-full',
                              item.readAt === null ? 'bg-primary' : 'bg-transparent',
                            )}
                            aria-hidden="true"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <Badge variant={meta.badgeVariant}>{meta.label()}</Badge>
                              <span className="truncate text-sm font-medium">{item.title}</span>
                            </div>
                            <p className="text-muted-foreground mt-0.5 line-clamp-2 text-xs">
                              {item.content}
                            </p>
                            <time className="text-muted-foreground mt-1 block text-[0.7rem] tabular-nums">
                              {formatDateTime(item.createdAt)}
                            </time>
                          </div>
                        </div>
                      </button>
                    )
                  })
                )}
                {listQuery.hasNextPage ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="w-full"
                    disabled={listQuery.isFetchingNextPage}
                    onClick={() => void listQuery.fetchNextPage()}
                  >
                    {listQuery.isFetchingNextPage ? m.inbox_loading_more() : m.inbox_load_more()}
                  </Button>
                ) : null}
              </div>
            </>
          ) : (
            <div className="flex max-h-96 flex-col gap-1 overflow-y-auto p-1">
              {noticesQuery.isLoading ? (
                <div className="space-y-2 p-1">
                  <Skeleton className="h-14 w-full" />
                  <Skeleton className="h-14 w-full" />
                  <Skeleton className="h-14 w-full" />
                </div>
              ) : notices.length === 0 ? (
                <div className="text-muted-foreground flex flex-col items-center gap-1 px-4 py-10 text-center">
                  <Bell className="size-6 opacity-40" />
                  <p className="text-sm">{m.inbox_empty_notices()}</p>
                </div>
              ) : (
                notices.map((item) => {
                  const meta = NOTICE_TYPE_META[item.noticeType]
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => void handleNoticeClick(item)}
                      className={cn(
                        'hover:bg-muted/60 w-full rounded-md px-2.5 py-2 text-left transition-colors',
                        !item.isRead && 'bg-primary/5',
                      )}
                    >
                      <div className="flex items-start gap-2">
                        <span
                          className={cn(
                            'mt-1.5 size-2 shrink-0 rounded-full',
                            item.isRead ? 'bg-transparent' : 'bg-destructive',
                          )}
                          aria-hidden="true"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            {item.isPinned ? (
                              <Pin
                                className="text-muted-foreground size-3.5 shrink-0"
                                aria-label={m.inbox_pinned_aria()}
                              />
                            ) : null}
                            <Badge variant={meta.badgeVariant}>{meta.label()}</Badge>
                            <span className="truncate text-sm font-medium">{item.title}</span>
                          </div>
                          <time className="text-muted-foreground mt-1 block text-[0.7rem] tabular-nums">
                            {item.publishedAt ? formatDateTime(item.publishedAt) : '—'}
                          </time>
                        </div>
                      </div>
                    </button>
                  )
                })
              )}
              {noticesQuery.hasNextPage ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="w-full"
                  disabled={noticesQuery.isFetchingNextPage}
                  onClick={() => void noticesQuery.fetchNextPage()}
                >
                  {noticesQuery.isFetchingNextPage ? m.inbox_loading_more() : m.inbox_load_more()}
                </Button>
              ) : null}
            </div>
          )}
        </PopoverContent>
      </Popover>

      <NoticeReaderDialog notice={selectedNotice} open={readerOpen} onOpenChange={setReaderOpen} />
    </>
  )
}
