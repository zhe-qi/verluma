import { buildApiUrl } from '@/lib/api-base'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { useTabsStore } from '@/stores/tabs-store'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

// #region template:import-export
const ExportCompletedPayload = z.object({
  jobId: z.string(),
  jobType: z.string().optional(),
  filename: z.string().optional(),
  rowCount: z.number().optional(),
})

const ImportCompletedPayload = z.object({
  jobId: z.string(),
  jobType: z.string().optional(),
  totalRows: z.number().optional(),
  failedRows: z.number().optional(),
})
const ImportFailedPayload = ImportCompletedPayload.pick({ jobType: true })
// #endregion template:import-export

const NotificationPayload = z.object({
  category: z.enum(['system', 'security']),
  title: z.string().min(1),
  content: z.string().optional(),
})
const NoticePayload = z.object({ title: z.string().optional() })

function parseEventData<T>(data: string, schema: z.ZodType<T>): T | undefined {
  let json: unknown
  try {
    json = JSON.parse(data)
  } catch {
    return undefined
  }
  return schema.safeParse(json).data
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
      const payload = parseEventData(event.data, ExportCompletedPayload)
      if (!payload) {
        return
      }
      void queryClient.invalidateQueries({ queryKey: orpc.exports.list.key() })
      const label = payload.filename ?? payload.jobType ?? payload.jobId
      const rowInfo =
        typeof payload.rowCount === 'number' ? m.export_row_count({ count: payload.rowCount }) : ''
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
      const payload = parseEventData(event.data, ImportCompletedPayload)
      invalidateImportQueries(payload?.jobType)
      if (!payload) {
        return
      }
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
    }

    const onImportFailed = (event: MessageEvent<string>) => {
      invalidateImportQueries(parseEventData(event.data, ImportFailedPayload)?.jobType)
      toast.error(m.import_failed_hint())
    }
    // #endregion template:import-export

    const onNotificationCreated = (event: MessageEvent<string>) => {
      // 站内信落库后统一刷新未读汇总与列表，保证红点与消息流实时同步
      void queryClient.invalidateQueries({ queryKey: orpc.notifications.unreadSummary.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.notifications.list.key() })
      const payload = parseEventData(event.data, NotificationPayload)
      if (payload) {
        toast.info(payload.title, { description: payload.content })
      }
    }

    const onNoticePublished = (event: MessageEvent<string>) => {
      // 公告发布后刷新未读汇总、收件箱公告列表与后台公告管理列表
      void queryClient.invalidateQueries({ queryKey: orpc.notifications.unreadSummary.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.notifications.listNotices.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.notices.list.key() })
      const title = parseEventData(event.data, NoticePayload)?.title
      toast.info(title ? m.notice_named({ title }) : m.notice_received())
    }

    const onRevoked = () => {
      source.close()
      // 主动退出时服务端会推送 revoked，此时由退出流程静默清理并跳转，不提示「被下线」
      if (isSigningOut()) {
        return
      }
      useAuthStore.getState().auth.reset()
      useSettingsModalStore.getState().reset()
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
