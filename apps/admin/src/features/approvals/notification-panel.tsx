import { evaluateUserPermission } from '@/components/can'
import { Checkbox } from '@/components/ui/checkbox'
import { InboxList } from '@/features/system/notifications/inbox-list'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { useRouter } from '@tanstack/react-router'
import { useRef, useState } from 'react'

import type { ApprovalNotification } from '@verluma/contract'

import { displayApprovalNotification } from './presentation'
import { APPROVAL_PAGE_SIZE, invalidateApprovalNotifications, nextApprovalCursor } from './queries'

export function ApprovalNotificationPanel({
  active,
  onNavigate,
}: {
  active: boolean
  onNavigate: () => void
}) {
  const user = useAuthStore((state) => state.auth.user)
  const canRead = evaluateUserPermission(user, 'approval:read')
  const { navigate } = useRouter()
  const queryClient = useQueryClient()
  const filterRef = useRef<HTMLButtonElement>(null)
  const [unreadOnly, setUnreadOnly] = useState(false)
  const query = useInfiniteQuery({
    ...orpc.approvals.listNotifications.infiniteOptions({
      input: (cursor: string | null) => ({
        cursor: cursor ?? undefined,
        limit: APPROVAL_PAGE_SIZE,
        unreadOnly: unreadOnly || undefined,
      }),
      initialPageParam: null,
      getNextPageParam: nextApprovalCursor,
    }),
    enabled: active,
  })

  async function open(item: ApprovalNotification) {
    if (item.readAt === null) {
      try {
        await orpcClient.approvals.readNotification({ id: item.id })
        if (!canRead) {
          filterRef.current?.focus()
        }
        invalidateApprovalNotifications(queryClient)
      } catch (error) {
        applyServerError(error)
      }
    }
    if (canRead) {
      onNavigate()
      void navigate({ to: '/approvals', search: { id: item.instanceId } })
    }
  }

  return (
    <>
      <div className="border-border flex items-center border-b px-3 py-2">
        <label className="text-muted-foreground flex items-center gap-1.5 text-xs">
          <Checkbox ref={filterRef} checked={unreadOnly} onCheckedChange={setUnreadOnly} />
          {m.inbox_unread_only()}
        </label>
      </div>
      <InboxList
        key={unreadOnly ? 'unread' : 'all'}
        active={active}
        query={query}
        emptyLabel={
          unreadOnly ? m.approvals_notification_unread_empty() : m.approvals_notification_empty()
        }
        estimatedRowHeight={76}
        renderItem={(item) => {
          const { title, content } = displayApprovalNotification(item)
          return (
            <button
              type="button"
              onClick={() => void open(item)}
              disabled={!canRead && item.readAt !== null}
              aria-label={
                canRead || item.readAt !== null
                  ? undefined
                  : `${title} · ${m.approvals_notification_mark_read()}`
              }
              className={cn(
                'hover:bg-muted/60 focus-visible:ring-ring flex w-full items-start gap-2 rounded-md px-2.5 py-2 text-start focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-none',
                item.readAt === null && 'bg-primary/5',
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'mt-1.5 size-2 shrink-0 rounded-full',
                  item.readAt === null && 'bg-primary',
                )}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{title}</span>
                <span className="text-muted-foreground block text-xs">{content}</span>
                <time
                  dateTime={item.createdAt}
                  className="text-muted-foreground mt-1 block text-xs tabular-nums"
                >
                  {formatDateTime(item.createdAt)}
                </time>
              </span>
            </button>
          )
        }}
      />
    </>
  )
}
