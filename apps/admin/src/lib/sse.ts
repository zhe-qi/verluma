import { subscribeApprovalEvents } from '@/config/approvals.gen'
import { subscribeJobEvents } from '@/config/exports.gen'
import { buildApiUrl } from '@/lib/api-base'
import { invalidateNoticeQueries } from '@/lib/notice-query'
import { showNotificationToast } from '@/lib/notification-preferences'
import { orpc } from '@/lib/orpc'
import { parseEventData } from '@/lib/sse-payload'
import { m } from '@/paraglide/messages.js'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { useTabsStore } from '@/stores/tabs-store'
import { type QueryClient, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

const NotificationPayload = z.object({
  category: z.enum(['system', 'security']),
  title: z.string().min(1),
  content: z.string().optional(),
})
const NoticePayload = z.object({ title: z.string().optional(), noticeType: z.string().optional() })

function isCurrentSession(userId: string) {
  return !isSigningOut() && useAuthStore.getState().auth.user?.id === userId
}

export function subscribeStreamRecovery(
  source: EventTarget & Pick<EventSource, 'close'>,
  queryClient: QueryClient,
  userId: string,
) {
  let consecutiveErrors = 0
  const onOpen = () => {
    if (!isCurrentSession(userId)) {
      source.close()
      return
    }
    if (consecutiveErrors === 0) {
      return
    }
    consecutiveErrors = 0
    // 断线期间的事件不会重放。只补刷可能遗漏的数据，不为历史消息弹提示。
    invalidateNoticeQueries(queryClient)
    void queryClient.invalidateQueries({ queryKey: orpc.notifications.list.key() })
  }
  const onError = () => {
    consecutiveErrors += 1
    // 会话失效或连续异常达到阈值后主动关闭，防止浏览器无限退避刷 401/403
    if (consecutiveErrors >= 3 || !isCurrentSession(userId)) {
      source.close()
    }
  }
  source.addEventListener('open', onOpen)
  source.addEventListener('error', onError)
  return () => {
    source.removeEventListener('open', onOpen)
    source.removeEventListener('error', onError)
  }
}

/**
 * 订阅后端 `/api/events/stream` SSE 实时通知（异步导出完成时弹窗提示并自动刷新导出列表）。
 */
export function useAdminSseStream(): void {
  const userId = useAuthStore((state) => state.auth.user?.id)
  const queryClient = useQueryClient()

  useEffect(() => {
    if (!userId) {
      return
    }

    const source = new EventSource(buildApiUrl('/api/events/stream'), { withCredentials: true })
    const unsubscribeRecovery = subscribeStreamRecovery(source, queryClient, userId)
    const unsubscribeApprovals = subscribeApprovalEvents(source, queryClient)
    const unsubscribeJobs = subscribeJobEvents(source, queryClient, (kind) =>
      showNotificationToast(userId, kind),
    )

    const onNotificationCreated = (event: MessageEvent<string>) => {
      if (!isCurrentSession(userId)) {
        return
      }
      // 站内信落库后统一刷新未读汇总与列表，保证红点与消息流实时同步
      void queryClient.invalidateQueries({ queryKey: orpc.notifications.unreadSummary.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.notifications.list.key() })
      const payload = parseEventData(event.data, NotificationPayload)
      if (payload) {
        toast.info(payload.title, { description: payload.content })
      }
    }

    const onNoticePublished = (event: MessageEvent<string>) => {
      if (!isCurrentSession(userId)) {
        return
      }
      invalidateNoticeQueries(queryClient)
      const notice = parseEventData(event.data, NoticePayload)
      const title = notice?.title
      if (notice?.noticeType !== 'announcement' || showNotificationToast(userId, 'notice')) {
        toast.info(title ? m.notice_named({ title }) : m.notice_received())
      }
    }

    const onRevoked = () => {
      source.close()
      // 主动退出时服务端会推送 revoked，此时由退出流程静默清理并跳转，不提示「被下线」
      if (!isCurrentSession(userId)) {
        return
      }
      useAuthStore.getState().auth.reset()
      useSettingsModalStore.getState().reset()
      useTabsStore.getState().reset()
      queryClient.clear()
      toast.error(m.session_revoked())
    }

    source.addEventListener('notification.created', onNotificationCreated as EventListener)
    source.addEventListener('notice.published', onNoticePublished as EventListener)
    source.addEventListener('revoked', onRevoked as EventListener)

    return () => {
      unsubscribeApprovals()
      unsubscribeJobs()
      unsubscribeRecovery()
      source.removeEventListener('notification.created', onNotificationCreated as EventListener)
      source.removeEventListener('notice.published', onNoticePublished as EventListener)
      source.removeEventListener('revoked', onRevoked as EventListener)
      source.close()
    }
  }, [queryClient, userId])
}
