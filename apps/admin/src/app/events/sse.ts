import { parseEventData } from '@/app/events/sse-payload'
import { refreshApprovalEvents, subscribeApprovalEvents } from '@/app/modules/approvals.gen'
import { refreshJobEvents, subscribeJobEvents } from '@/app/modules/exports.gen'
import { buildApiUrl } from '@/lib/api-base'
import { isTransientRequestError } from '@/lib/error-handler'
import { invalidateNoticeQueries, noticeQueryKeys } from '@/lib/notice-query'
import { showNotificationToast } from '@/lib/notification-preferences'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { useTabsStore } from '@/stores/tabs-store'
import { Batcher } from '@tanstack/react-pacer'
import { hashKey, type QueryClient, type QueryKey, useQueryClient } from '@tanstack/react-query'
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

export function subscribeStreamRecovery(queryClient: QueryClient, userId: string) {
  const controller = new AbortController()
  const { signal } = controller
  let consecutiveErrors = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let disconnect: (() => void) | undefined
  let offline = typeof navigator !== 'undefined' && navigator.onLine === false
  let pendingCheck: AbortController | undefined
  const active = () => !signal.aborted && isCurrentSession(userId)

  // 批次跟随登录会话，短暂断网仍保留已收到的刷新，退出则丢弃。
  const batch = new Batcher<QueryKey[]>(
    (events) => {
      if (!active()) {
        return
      }
      const keys = new Map(events.flat().map((key) => [hashKey(key), key]))
      for (const queryKey of keys.values()) {
        void queryClient.invalidateQueries({ queryKey })
      }
    },
    { wait: 75, maxSize: 20 },
  )
  const refresh = (...keys: QueryKey[]) => batch.addItem(keys)

  function pause() {
    clearTimeout(retryTimer)
    pendingCheck?.abort()
    pendingCheck = undefined
    disconnect?.()
    disconnect = undefined
  }

  function stop() {
    controller.abort()
    batch.cancel()
    batch.clear()
    pause()
  }

  function onOpen() {
    if (!active()) {
      stop()
      return
    }
    if (consecutiveErrors === 0) {
      return
    }
    consecutiveErrors = 0
    // 断线期间的事件不会重放。只补刷可能遗漏的数据，不为历史消息弹提示。
    invalidateNoticeQueries(queryClient)
    void queryClient.invalidateQueries({ queryKey: orpc.notifications.list.key() })
    refreshApprovalEvents(queryClient)
    refreshJobEvents(queryClient)
  }

  function onFailure(closed: boolean) {
    if (!active()) {
      stop()
      return
    }
    consecutiveErrors++
    // 短时断线交给浏览器重连。永久关闭或连续出错时先退避，再核对会话。
    if (closed || consecutiveErrors >= 3) {
      pause()
      const delay = consecutiveErrors >= 3 ? 30_000 : 1_000 * consecutiveErrors
      retryTimer = setTimeout(() => void recover(), delay)
    }
  }

  async function recover() {
    if (!active() || offline || pendingCheck || disconnect) {
      return
    }
    // EventSource 不暴露响应状态。只核对会话，不让晚到的探测结果覆盖登录资料。
    const check = new AbortController()
    pendingCheck = check
    try {
      const me = await orpcClient.auth.me(undefined, { signal: check.signal })
      if (check.signal.aborted) {
        return
      }
      if (
        !active() ||
        me.user.id !== userId ||
        me.user.mustChangePassword ||
        (me.twoFactorRequired && !me.user.twoFactorEnabled)
      ) {
        stop()
      } else {
        connect()
      }
    } catch (error) {
      if (check.signal.aborted) {
        return
      }
      if (isTransientRequestError(error)) {
        onFailure(true)
      } else {
        stop()
      }
    } finally {
      if (pendingCheck === check) {
        pendingCheck = undefined
      }
    }
  }

  function connect() {
    const source = new EventSource(buildApiUrl('/api/events/stream'), { withCredentials: true })
    const onError = () => onFailure(source.readyState === EventSource.CLOSED)
    source.addEventListener('open', onOpen)
    source.addEventListener('error', onError)
    const unsubscribe = subscribeAdminEvents(source, queryClient, userId, stop, refresh)
    disconnect = () => {
      source.removeEventListener('open', onOpen)
      source.removeEventListener('error', onError)
      unsubscribe()
    }
  }

  function onOffline() {
    offline = true
    consecutiveErrors = Math.max(consecutiveErrors, 1)
    pause()
  }

  function onOnline() {
    offline = false
    clearTimeout(retryTimer)
    void recover()
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('offline', onOffline, { signal })
    window.addEventListener('online', onOnline, { signal })
  }
  if (offline) {
    onOffline()
  } else {
    connect()
  }
  return stop
}

function subscribeAdminEvents(
  source: EventSource,
  queryClient: QueryClient,
  userId: string,
  stop: () => void,
  refresh: (...keys: QueryKey[]) => void,
) {
  const unsubscribeApprovals = subscribeApprovalEvents(source, refresh)
  const unsubscribeJobs = subscribeJobEvents(source, refresh, (kind) =>
    showNotificationToast(userId, kind),
  )

  const onNotificationCreated = (event: MessageEvent<string>) => {
    if (!isCurrentSession(userId)) {
      return
    }
    // 站内信落库后统一刷新未读汇总与列表，保证红点与消息流实时同步
    refresh(orpc.notifications.unreadSummary.key(), orpc.notifications.list.key())
    const payload = parseEventData(event.data, NotificationPayload)
    if (payload) {
      toast.info(payload.title, { description: payload.content })
    }
  }

  const onNoticePublished = (event: MessageEvent<string>) => {
    if (!isCurrentSession(userId)) {
      return
    }
    refresh(...noticeQueryKeys())
    const notice = parseEventData(event.data, NoticePayload)
    const title = notice?.title
    if (notice?.noticeType !== 'announcement' || showNotificationToast(userId, 'notice')) {
      toast.info(title ? m.notice_named({ title }) : m.notice_received())
    }
  }

  const onRevoked = () => {
    stop()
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
    source.removeEventListener('notification.created', onNotificationCreated as EventListener)
    source.removeEventListener('notice.published', onNoticePublished as EventListener)
    source.removeEventListener('revoked', onRevoked as EventListener)
    source.close()
  }
}

/** 同一账号只保留一条实时通知连接。 */
export function useAdminSseStream(): void {
  const userId = useAuthStore((state) => state.auth.user?.id)
  const queryClient = useQueryClient()

  useEffect(() => {
    if (userId) {
      return subscribeStreamRecovery(queryClient, userId)
    }
  }, [queryClient, userId])
}
