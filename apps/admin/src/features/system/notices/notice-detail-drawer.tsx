import { Can } from '@/components/can'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { StatusBadge } from '@/components/status-badge'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import type { DetailNavigation } from '@/hooks/use-linked-detail-drawer'
import { formatDateTime } from '@/lib/format-date'
import { m } from '@/paraglide/messages.js'
import { Pencil, Pin, Send, Undo2 } from 'lucide-react'
import { lazy, Suspense } from 'react'

import { type Notice, type NoticeDetail } from '@verluma/contract'

import { NOTICE_STATUS_META, NOTICE_TARGET_SCOPE_META, NOTICE_TYPE_META } from './notice-meta'

const RichTextContent = lazy(() => import('@/components/rich-text/rich-text-content'))

interface NoticeDetailDrawerProps {
  readonly navigation?: DetailNavigation
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onOpenChangeComplete: (open: boolean) => void
  readonly notice: NoticeDetail | null
  readonly isLoading: boolean
  readonly isError: boolean
  readonly onRetry: () => void
  readonly onEdit: (notice: Notice) => void
  readonly publishLabel?: string
  readonly onPublish: (notice: NoticeDetail) => void
  readonly onRevoke: (notice: Notice) => void
}

/** 受众范围明细：全员直接展示，定向范围展示数量与已选目标标识。 */
function NoticeAudience({ notice }: { readonly notice: Notice }) {
  if (notice.targetScope === 'all') {
    return <span>{m.notices_scope_all()}</span>
  }

  const ids =
    notice.targetScope === 'departments' ? notice.targetDepartmentIds : notice.targetRoleIds
  const unit =
    notice.targetScope === 'departments'
      ? m.notices_audience_unit_department()
      : m.notices_audience_unit_role()
  const scopeLabel = NOTICE_TARGET_SCOPE_META[notice.targetScope].label()

  return (
    <div className="space-y-1.5">
      <span>{m.notices_audience_summary({ scope: scopeLabel, count: ids.length, unit })}</span>
      {ids.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {ids.map((id) => (
            <code
              key={id}
              className="border-border bg-muted text-muted-foreground rounded border px-1.5 py-0.5 font-mono text-[0.6875rem] tabular-nums"
            >
              {id}
            </code>
          ))}
        </div>
      ) : (
        <span className="text-muted-foreground">{m.notices_audience_unspecified({ unit })}</span>
      )}
    </div>
  )
}

/**
 * 公告详情抽屉：展示置顶 / 类型 / 状态徽章、已读统计、受众范围与关键时间线，
 * 并在底部按当前状态提供受权限保护的快捷操作。
 */
export function NoticeDetailDrawer({
  navigation,
  open,
  onOpenChange,
  onOpenChangeComplete,
  notice,
  isLoading,
  isError,
  onRetry,
  onEdit,
  publishLabel,
  onPublish,
  onRevoke,
}: NoticeDetailDrawerProps) {
  const typeMeta = notice ? NOTICE_TYPE_META[notice.noticeType] : null
  const statusMeta = notice ? NOTICE_STATUS_META[notice.status] : null

  const footer = notice ? (
    <div className="flex w-full flex-wrap items-center justify-end gap-2">
      <Can permission="notice:write">
        {notice.status === 'draft' && (
          <>
            <Button variant="outline" size="sm" onClick={() => onEdit(notice)}>
              <Pencil className="size-3.5" />
              {m.notices_detail_edit_draft()}
            </Button>
            {publishLabel && (
              <Button size="sm" onClick={() => onPublish(notice)}>
                <Send className="size-3.5" />
                {publishLabel}
              </Button>
            )}
          </>
        )}
        {notice.status === 'published' && (
          <Button variant="outline" size="sm" onClick={() => onRevoke(notice)}>
            <Undo2 className="size-3.5" />
            {m.notices_detail_revoke()}
          </Button>
        )}
      </Can>
    </div>
  ) : undefined

  return (
    <DetailDrawerShell
      navigation={navigation}
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
      title={m.notices_detail_title()}
      description={notice?.title}
      footer={footer}
      isLoading={isLoading}
      isError={isError}
      onRetry={onRetry}
    >
      {notice && typeMeta && statusMeta && (
        <div className="space-y-5">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {notice.isPinned && (
                <Badge variant="default">
                  <Pin className="size-3" aria-hidden />
                  {m.notices_pin()}
                </Badge>
              )}
              <Badge variant={typeMeta.badgeVariant}>{typeMeta.label()}</Badge>
              <StatusBadge tone={statusMeta.tone}>{statusMeta.label()}</StatusBadge>
            </div>
            <h3 className="text-base font-semibold break-words">{notice.title}</h3>
          </div>

          <dl className="border-border bg-muted/30 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 rounded-lg border p-3 text-xs">
            <dt className="text-muted-foreground">{m.notices_detail_read_count_label()}</dt>
            <dd className="tabular-nums">
              {m.notices_detail_read_count_value({ count: notice.readCount })}
            </dd>

            <dt className="text-muted-foreground">{m.notices_detail_publisher()}</dt>
            <dd>{notice.publisherName ?? '—'}</dd>

            <dt className="text-muted-foreground">{m.notices_detail_audience()}</dt>
            <dd>
              <NoticeAudience notice={notice} />
            </dd>

            <dt className="text-muted-foreground">{m.notices_detail_created_at()}</dt>
            <dd className="tabular-nums">{formatDateTime(notice.createdAt)}</dd>

            <dt className="text-muted-foreground">{m.notices_detail_updated_at()}</dt>
            <dd className="tabular-nums">{formatDateTime(notice.updatedAt)}</dd>

            <dt className="text-muted-foreground">{m.notices_detail_published_at()}</dt>
            <dd className="tabular-nums">{formatDateTime(notice.publishedAt ?? '')}</dd>

            <dt className="text-muted-foreground">{m.notices_detail_revoked_at()}</dt>
            <dd className="tabular-nums">{formatDateTime(notice.revokedAt ?? '')}</dd>
          </dl>

          <div className="space-y-2">
            <p className="text-sm font-medium">{m.notices_detail_content()}</p>
            <div className="border-border bg-muted/20 rounded-lg border p-3">
              <Suspense fallback={<Skeleton className="h-14 w-full" />}>
                <RichTextContent value={notice.content} />
              </Suspense>
            </div>
          </div>
        </div>
      )}
    </DetailDrawerShell>
  )
}
