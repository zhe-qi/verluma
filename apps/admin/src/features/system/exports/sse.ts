import { parseEventData } from '@/app/events/sse-payload'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import type { QueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { z } from 'zod'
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

export function subscribeJobEvents(
  source: EventSource,
  queryClient: QueryClient,
  showToast: (kind: 'import' | 'export') => boolean = () => true,
) {
  const onExportCompleted = (event: MessageEvent<string>) => {
    const payload = parseEventData(event.data, ExportCompletedPayload)
    if (!payload) {
      return
    }
    void queryClient.invalidateQueries({ queryKey: orpc.exports.key() })
    if (!showToast('export')) {
      return
    }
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
    void queryClient.invalidateQueries({ queryKey: orpc.exports.key() })
    toast.error(m.export_async_failed())
  }

  const invalidateImportQueries = (jobType?: string) => {
    void queryClient.invalidateQueries({ queryKey: orpc.imports.key() })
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
      typeof payload.totalRows === 'number' ? m.import_row_count({ count: payload.totalRows }) : ''
    if (failedRows > 0) {
      toast.warning(m.import_partial({ totalInfo, failedRows }), {
        description: m.import_report_hint(),
      })
    } else if (showToast('import')) {
      toast.success(m.import_finished({ totalInfo }), {
        description: m.task_number({ id: payload.jobId }),
      })
    }
  }

  const onImportFailed = (event: MessageEvent<string>) => {
    invalidateImportQueries(parseEventData(event.data, ImportFailedPayload)?.jobType)
    toast.error(m.import_failed_hint())
  }

  source.addEventListener('export.completed', onExportCompleted as EventListener)
  source.addEventListener('export.failed', onExportFailed as EventListener)
  source.addEventListener('import.completed', onImportCompleted as EventListener)
  source.addEventListener('import.failed', onImportFailed as EventListener)
  return () => {
    source.removeEventListener('export.completed', onExportCompleted as EventListener)
    source.removeEventListener('export.failed', onExportFailed as EventListener)
    source.removeEventListener('import.completed', onImportCompleted as EventListener)
    source.removeEventListener('import.failed', onImportFailed as EventListener)
  }
}
