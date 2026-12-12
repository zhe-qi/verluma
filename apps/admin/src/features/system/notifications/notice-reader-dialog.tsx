import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { formatDateTime } from '@/lib/format-date'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useQuery } from '@tanstack/react-query'
import { Pin } from 'lucide-react'
import { lazy, Suspense } from 'react'

import { type InboxNoticeItem } from '@verluma/contract'

import { NOTICE_TYPE_META } from './inbox-meta'

const RichTextContent = lazy(() => import('@/components/rich-text/rich-text-content'))

interface NoticeReaderDialogProps {
  readonly notice: InboxNoticeItem | null
  readonly onRead: (notice: InboxNoticeItem) => void
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
}

/**
 * 系统公告阅读弹窗：展示公告全文、类型、发布人与发布时间，正文保留换行并在限高区域滚动。
 */
export function NoticeReaderDialog({
  notice,
  open,
  onOpenChange,
  onRead,
}: NoticeReaderDialogProps) {
  const query = useQuery({
    ...orpc.notifications.getNotice.queryOptions({
      input: { noticeId: open && notice ? notice.id : '' },
    }),
    enabled: Boolean(open && notice),
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const typeMeta = notice ? NOTICE_TYPE_META[notice.noticeType] : null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        {notice && typeMeta ? (
          <>
            <DialogHeader>
              <div className="flex flex-wrap items-center gap-1.5">
                {notice.isPinned ? (
                  <Badge variant="secondary">
                    <Pin />
                    {m.inbox_pinned()}
                  </Badge>
                ) : null}
                <Badge variant={typeMeta.badgeVariant}>{typeMeta.label()}</Badge>
              </div>
              <DialogTitle>{notice.title}</DialogTitle>
              <DialogDescription className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span>{notice.publisherName ?? m.inbox_publisher_system()}</span>
                <span aria-hidden="true">·</span>
                <time className="tabular-nums">
                  {notice.publishedAt ? formatDateTime(notice.publishedAt) : '—'}
                </time>
              </DialogDescription>
            </DialogHeader>
            <div className="max-h-96 overflow-y-auto">
              {query.isError ? (
                <div role="alert" className="flex items-center justify-between">
                  {m.detail_load_failed()}
                  <Button variant="outline" onClick={() => void query.refetch()}>
                    {m.common_retry()}
                  </Button>
                </div>
              ) : query.data && !query.isFetching && open ? (
                <Suspense fallback={<Skeleton className="h-14 w-full" />}>
                  <RichTextContent
                    key={notice.id}
                    value={query.data.content}
                    onReady={notice.isRead ? undefined : () => onRead(notice)}
                  />
                </Suspense>
              ) : (
                <Skeleton className="h-14 w-full" />
              )}
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                {m.inbox_close()}
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
