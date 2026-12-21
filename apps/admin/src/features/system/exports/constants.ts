import { type StatusTone } from '@/components/status-badge'
import { m } from '@/paraglide/messages.js'

import {
  type ExportFileFormat,
  type ExportJob,
  type ImportJob,
  type ExportJobStatus,
  type ExportJobType,
  type ImportJobStatus,
  type ImportJobType,
} from '@verluma/contract'

/**
 * 异步导出任务类型标签：导出中心列表与概览看板共用，避免两处手抄。
 */
export const JOB_TYPE_LABELS: Record<ExportJobType, () => string> = {
  dicts: m.exports_job_type_dicts,
  params: m.exports_job_type_params,
  audit_logs: m.exports_job_type_audit_logs,
  login_logs: m.exports_job_type_login_logs,
  users: m.exports_job_type_users,
}

/** 导出任务状态标签：与契约 `EXPORT_JOB_STATUSES` 一一对齐。 */
export const EXPORT_STATUS_LABELS: Record<ExportJobStatus, () => string> = {
  pending: m.exports_status_pending,
  running: m.exports_status_running,
  succeeded: m.exports_status_succeeded,
  failed: m.exports_status_failed,
}

/** 导出任务状态语义色：排队中性、生成中提示、成功成功色、失败危险色。 */
export const EXPORT_STATUS_TONES: Record<ExportJobStatus, StatusTone> = {
  pending: 'neutral',
  running: 'info',
  succeeded: 'success',
  failed: 'danger',
}

/** 导出文件格式标签：创建弹窗选项与表格徽标共用。 */
export const EXPORT_FORMAT_LABELS: Record<ExportFileFormat, () => string> = {
  xlsx: m.exports_format_xlsx,
  csv: m.exports_format_csv,
}

/** 导出文件格式徽标文案：表格中以短横线展示。 */
export const EXPORT_FORMAT_BADGES: Record<ExportFileFormat, () => string> = {
  xlsx: m.exports_format_badge_xlsx,
  csv: m.exports_format_badge_csv,
}

/** 异步导入任务类型标签：与契约 `IMPORT_JOB_TYPES` 一一对齐。 */
export const IMPORT_JOB_TYPE_LABELS: Record<ImportJobType, () => string> = {
  users: m.imports_job_type_users,
}

/** 导入任务状态标签：与契约 `IMPORT_JOB_STATUSES` 一一对齐。 */
export const IMPORT_STATUS_LABELS: Record<ImportJobStatus, () => string> = {
  pending: m.imports_status_pending,
  running: m.imports_status_running,
  succeeded: m.imports_status_succeeded,
  partial_failed: m.imports_status_partial_failed,
  failed: m.imports_status_failed,
}

/** 导入任务状态语义色：成功成功色、部分成功提示、失败危险色。 */
export const IMPORT_STATUS_TONES: Record<ImportJobStatus, StatusTone> = {
  pending: 'neutral',
  running: 'info',
  succeeded: 'success',
  partial_failed: 'warning',
  failed: 'danger',
}

const IMPORT_STAGE_LABELS: Record<ImportJob['stage'], () => string> = {
  preflight: m.transfer_preflight,
  confirmation: m.transfer_confirmation,
  commit: m.transfer_commit,
  report: m.transfer_report,
  done: m.transfer_done,
  cancelled: m.transfer_cancelled,
}

const EXPORT_STAGE_LABELS: Record<ExportJob['stage'], () => string> = {
  prepare: m.transfer_prepare,
  approval: m.transfer_approval,
  publish: m.transfer_publish,
  done: m.transfer_done,
  cancelled: m.transfer_cancelled,
}

export function importStatus(job: ImportJob) {
  return job.stage === 'done'
    ? IMPORT_STATUS_LABELS[job.status]()
    : IMPORT_STAGE_LABELS[job.stage]()
}

export function exportStatus(job: ExportJob) {
  return job.stage === 'done'
    ? EXPORT_STATUS_LABELS[job.status]()
    : EXPORT_STAGE_LABELS[job.stage]()
}

/** 待人工操作期间仍需接收其他会话提交、撤销与到期回收的状态。 */
export function taskPollInterval(
  jobs: readonly (ExportJob | ImportJob)[] | undefined,
  activeMs = 5000,
) {
  let waiting = false
  for (const job of jobs ?? []) {
    if (job.status !== 'pending' && job.status !== 'running') {
      continue
    }
    if (job.stage !== 'approval' && job.stage !== 'confirmation') {
      return activeMs
    }
    waiting = true
  }
  return waiting ? 30_000 : false
}
