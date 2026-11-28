import { type StatusTone } from '@/components/status-badge'

import {
  type ExportFileFormat,
  type ExportJobStatus,
  type ExportJobType,
  type ImportJobStatus,
  type ImportJobType,
} from '@verluma/contract'

/**
 * 异步导出任务类型中文标签：导出中心列表与概览看板共用，避免两处手抄。
 */
export const JOB_TYPE_LABELS: Record<ExportJobType, string> = {
  dicts: '数据字典',
  params: '系统参数',
  audit_logs: '审计日志',
  login_logs: '登录日志',
  users: '用户列表',
}

/** 导出任务状态中文标签：与契约 `EXPORT_JOB_STATUSES` 一一对齐。 */
export const EXPORT_STATUS_LABELS: Record<ExportJobStatus, string> = {
  pending: '排队中',
  running: '生成中',
  succeeded: '已完成',
  failed: '失败',
}

/** 导出任务状态语义色：排队中性、生成中提示、成功成功色、失败危险色。 */
export const EXPORT_STATUS_TONES: Record<ExportJobStatus, StatusTone> = {
  pending: 'neutral',
  running: 'info',
  succeeded: 'success',
  failed: 'danger',
}

/** 导出文件格式中文标签：创建弹窗选项与表格徽标共用。 */
export const EXPORT_FORMAT_LABELS: Record<ExportFileFormat, string> = {
  xlsx: 'Excel (.xlsx)',
  csv: 'CSV (.csv)',
}

/** 导出文件格式徽标文案：表格中以短横线展示。 */
export const EXPORT_FORMAT_BADGES: Record<ExportFileFormat, string> = {
  xlsx: 'XLSX',
  csv: 'CSV',
}

/** 异步导入任务类型中文标签：与契约 `IMPORT_JOB_TYPES` 一一对齐。 */
export const IMPORT_JOB_TYPE_LABELS: Record<ImportJobType, string> = {
  users: '用户批量导入',
}

/** 导入任务状态中文标签：与契约 `IMPORT_JOB_STATUSES` 一一对齐。 */
export const IMPORT_STATUS_LABELS: Record<ImportJobStatus, string> = {
  pending: '排队中',
  running: '导入中',
  succeeded: '全部成功',
  partial_failed: '部分失败',
  failed: '失败',
}

/** 导入任务状态语义色：成功成功色、部分成功提示、失败危险色。 */
export const IMPORT_STATUS_TONES: Record<ImportJobStatus, StatusTone> = {
  pending: 'neutral',
  running: 'info',
  succeeded: 'success',
  partial_failed: 'warning',
  failed: 'danger',
}
