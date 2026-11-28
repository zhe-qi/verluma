import { buildApiUrl } from '@/lib/api-base'
import { orpc, orpcClient } from '@/lib/orpc'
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
        const rowInfo = typeof payload.rowCount === 'number' ? `（共 ${payload.rowCount} 条）` : ''
        toast.success(`导出任务已完成：${label}${rowInfo}`, {
          description: `任务编号：${payload.jobId}`,
          action: {
            label: '立即下载',
            onClick: () => {
              void orpcClient.exports
                .presignDownload({ id: payload.jobId })
                .then((res) => {
                  window.open(res.downloadUrl, '_blank', 'noopener,noreferrer')
                })
                .catch(() => {
                  toast.error('获取下载链接失败，请前往导出中心重试')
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
      toast.error('异步导出任务执行失败，请前往导出中心查看原因')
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
          typeof payload.totalRows === 'number' ? `（共 ${payload.totalRows} 行）` : ''
        if (failedRows > 0) {
          toast.warning(`批量导入任务已完成${totalInfo}，其中 ${failedRows} 行导入失败`, {
            description: '可前往导入中心下载错误行报告并修正后重新导入。',
          })
        } else {
          toast.success(`批量导入任务已完成${totalInfo}`, {
            description: `任务编号：${payload.jobId}`,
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
      toast.error('批量导入任务执行失败，请前往导入中心查看原因')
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
        toast.info(payload.title ? `新系统公告：${payload.title}` : '收到新的系统公告')
      } catch {
        toast.info('收到新的系统公告')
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
      toast.error('当前会话已被下线，请重新登录')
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
