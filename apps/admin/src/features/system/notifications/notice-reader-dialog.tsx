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
import { formatDateTime } from '@/lib/format-date'
import { m } from '@/paraglide/messages.js'
import { Pin } from 'lucide-react'

import { type InboxNoticeItem } from '@verluma/contract'

import { NOTICE_TYPE_META } from './inbox-meta'

interface NoticeReaderDialogProps {
  readonly notice: InboxNoticeItem | null
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
}

/**
 * 系统公告阅读弹窗：展示公告全文、类型、发布人与发布时间，正文保留换行并在限高区域滚动。
 */
export function NoticeReaderDialog({ notice, open, onOpenChange }: NoticeReaderDialogProps) {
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
            <div className="max-h-96 overflow-y-auto text-sm leading-relaxed break-words whitespace-pre-wrap">
              {notice.content}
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
