import { m } from '@/paraglide/messages.js'

import { RECORD_STATUSES, type RecordStatus } from '@verluma/contract'

export const RECORD_STATUS_DICT_CODE = 'record_status'

/**
 * 通用启停状态的内置文案：与契约 `RECORD_STATUSES` 一一对齐，
 * 供列表徽标与表单下拉共用，避免各页手抄「启用 / 停用 / 禁用」。
 */
export const RECORD_STATUS_LABELS: Record<RecordStatus, string> = {
  active: m.status_active(),
  disabled: m.status_disabled(),
}

/** 表单下拉选项：直接由契约枚举投影，新增状态仅需扩展 `RECORD_STATUSES` 与标签映射。 */
export const RECORD_STATUS_OPTIONS = RECORD_STATUSES.map((value) => ({
  value,
  label: RECORD_STATUS_LABELS[value],
}))
