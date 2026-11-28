import { buildApiUrl } from '@/lib/api-base'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { useTabsStore } from '@/stores/tabs-store'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { toast } from 'sonner'

import { type NotificationCategory } from '@verluma/contract'

interface ExportCompletedPayload {
  readonly jobId: string
  readonly jobType?: string
  readonly resourceId?: string
  readonly filename?: string
  readonly rowCount?: number
}

interface ImportJobPayload {
  readonly jobId: string
  readonly jobType?: string
  readonly totalRows?: number
  readonly successRows?: number
  readonly failedRows?: number
  readonly errorMessage?: string
}

interface NotificationCreatedPayload {
  readonly id?: string
  readonly category?: NotificationCategory
  readonly title?: string
  readonly content?: string
}

interface NoticePublishedPayload {
  readonly noticeId?: string
  readonly title?: string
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
    let consecutiveErrors = 0

    const onOpen = () => {
      consecutiveErrors = 0
    }

    // #region template:import-export
    const onExportCompleted = (event: MessageEvent<string>) => {
      try {
        const payload = JSON.parse(event.data) as ExportCompletedPayload
        void queryClient.invalidateQueries({ queryKey: orpc.exports.list.key() })
        const label = payload.filename ?? payload.jobType ?? payload.jobId
        const rowInfo =
          typeof payload.rowCount === 'number'
            ? m.export_row_count({ count: payload.rowCount })
            : ''
        toast.success(m.export_finished({ label, rowInfo }), {
          description: m.task_number({ id: payload.jobId }),
          action: {
            label: m.download_now(),
            onClick: () => {
              void orpcClient.exports
                .presignDownload({ id: payload.jobId })
                .then((res) => {
                  window.open(res.downloadUrl, '_blank', 'noopener,noreferrer')
                })
                .catch(() => {
                  toast.error(m.download_url_failed())
                })
            },
          },
        })
      } catch {
        // 忽略非标准事件载荷
      }
    }

    const onExportFailed = () => {
      void queryClient.invalidateQueries({ queryKey: orpc.exports.list.key() })
      toast.error(m.export_async_failed())
    }

    const invalidateImportQueries = (jobType?: string) => {
      void queryClient.invalidateQueries({ queryKey: orpc.imports.list.key() })
      if (jobType === 'users') {
        void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
      }
    }

    const onImportCompleted = (event: MessageEvent<string>) => {
      try {
        const payload = JSON.parse(event.data) as ImportJobPayload
        invalidateImportQueries(payload.jobType)
        const failedRows = typeof payload.failedRows === 'number' ? payload.failedRows : 0
        const totalInfo =
          typeof payload.totalRows === 'number'
            ? m.import_row_count({ count: payload.totalRows })
            : ''
        if (failedRows > 0) {
          toast.warning(m.import_partial({ totalInfo, failedRows }), {
            description: m.import_report_hint(),
          })
        } else {
          toast.success(m.import_finished({ totalInfo }), {
            description: m.task_number({ id: payload.jobId }),
          })
        }
      } catch {
        // 忽略非标准事件载荷，仍触发列表刷新以拉取最新进度
        invalidateImportQueries()
      }
    }

    const onImportFailed = (event: MessageEvent<string>) => {
      let jobType: string | undefined
      try {
        const payload = JSON.parse(event.data) as ImportJobPayload
        jobType = payload.jobType
      } catch {
        jobType = undefined
      }
      invalidateImportQueries(jobType)
      toast.error(m.import_failed_hint())
    }
    // #endregion template:import-export

    const onNotificationCreated = (event: MessageEvent<string>) => {
      // 站内信落库后统一刷新未读汇总与列表，保证红点与消息流实时同步
      void queryClient.invalidateQueries({ queryKey: orpc.notifications.unreadSummary.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.notifications.list.key() })
      try {
        const payload = JSON.parse(event.data) as NotificationCreatedPayload
        // 导出 / 导入已由独立任务事件弹出完成或失败提示，这里仅对系统与安全类消息轻提示
        if ((payload.category === 'system' || payload.category === 'security') && payload.title) {
          toast.info(payload.title, { description: payload.content })
        }
      } catch {
        // 忽略非标准事件载荷，刷新缓存已在前面完成
      }
    }

    const onNoticePublished = (event: MessageEvent<string>) => {
      // 公告发布后刷新未读汇总、收件箱公告列表与后台公告管理列表
      void queryClient.invalidateQueries({ queryKey: orpc.notifications.unreadSummary.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.notifications.listNotices.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.notices.list.key() })
      try {
        const payload = JSON.parse(event.data) as NoticePublishedPayload
        toast.info(payload.title ? m.notice_named({ title: payload.title }) : m.notice_received())
      } catch {
        toast.info(m.notice_received())
      }
    }

    const onRevoked = () => {
      source.close()
      // 主动退出时服务端会推送 revoked，此时由退出流程静默清理并跳转，不提示「被下线」
      if (isSigningOut()) {
        return
      }
      useAuthStore.getState().auth.reset()
      useTabsStore.getState().reset()
      queryClient.clear()
      toast.error(m.session_revoked())
    }

    const onError = () => {
      consecutiveErrors += 1
      // 会话失效或连续异常达到阈值后主动关闭，防止浏览器无限退避刷 401/403
      if (consecutiveErrors >= 3 || !useAuthStore.getState().auth.user) {
        source.close()
      }
    }

    source.addEventListener('open', onOpen)
    source.addEventListener('export.completed', onExportCompleted as EventListener)
    source.addEventListener('export.failed', onExportFailed as EventListener)
    source.addEventListener('import.completed', onImportCompleted as EventListener)
    source.addEventListener('import.failed', onImportFailed as EventListener)
    source.addEventListener('notification.created', onNotificationCreated as EventListener)
    source.addEventListener('notice.published', onNoticePublished as EventListener)
    source.addEventListener('revoked', onRevoked as EventListener)
    source.addEventListener('error', onError)

    return () => {
      source.removeEventListener('open', onOpen)
      source.removeEventListener('export.completed', onExportCompleted as EventListener)
      source.removeEventListener('export.failed', onExportFailed as EventListener)
      source.removeEventListener('import.completed', onImportCompleted as EventListener)
      source.removeEventListener('import.failed', onImportFailed as EventListener)
      source.removeEventListener('notification.created', onNotificationCreated as EventListener)
      source.removeEventListener('notice.published', onNoticePublished as EventListener)
      source.removeEventListener('revoked', onRevoked as EventListener)
      source.removeEventListener('error', onError)
      source.close()
    }
  }, [queryClient, userId])
}
