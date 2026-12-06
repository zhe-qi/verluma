import { pgEnum } from 'drizzle-orm/pg-core'

import {
  AI_APPROVAL_STATUSES,
  AI_CONVERSATION_STATUSES,
  AI_MESSAGE_FINISH_REASONS,
  AI_MESSAGE_ROLES,
  AI_TOOL_EXECUTION_STATUSES,
  AI_TOOL_RISK_TIERS,
  DATA_SCOPE_TYPES,
  EXPORT_FILE_FORMATS,
  EXPORT_JOB_SOURCES,
  EXPORT_JOB_STATUSES,
  IMPORT_JOB_STATUSES,
  LOGIN_LOG_EVENTS,
  LOGIN_LOG_STATUSES,
  NOTICE_STATUSES,
  NOTICE_TARGET_SCOPES,
  NOTICE_TYPES,
  NOTIFICATION_CATEGORIES,
  PARAM_VALUE_TYPES,
  RECORD_STATUSES,
  RESOURCE_PURPOSES,
  RESOURCE_UPLOAD_STATUSES,
  RESOURCE_VISIBILITIES,
  WEBHOOK_EVENT_STATUSES,
} from '@verluma/contract/enums'

/** 与 `@verluma/contract` 枚举唯一真理源严格对齐的 PostgreSQL 枚举定义 */
export const recordStatusEnum = pgEnum('record_status', RECORD_STATUSES)
export const paramValueTypeEnum = pgEnum('param_value_type', PARAM_VALUE_TYPES)
export const dataScopeTypeEnum = pgEnum('data_scope_type', DATA_SCOPE_TYPES)
export const resourceVisibilityEnum = pgEnum('resource_visibility', RESOURCE_VISIBILITIES)
export const resourceUploadStatusEnum = pgEnum('resource_upload_status', RESOURCE_UPLOAD_STATUSES)
export const resourcePurposeEnum = pgEnum('resource_purpose', RESOURCE_PURPOSES)
export const exportJobStatusEnum = pgEnum('export_job_status', EXPORT_JOB_STATUSES)
export const exportJobSourceEnum = pgEnum('export_job_source', EXPORT_JOB_SOURCES)
export const exportFileFormatEnum = pgEnum('export_file_format', EXPORT_FILE_FORMATS)
export const importJobStatusEnum = pgEnum('import_job_status', IMPORT_JOB_STATUSES)
export const loginLogEventEnum = pgEnum('login_log_event', LOGIN_LOG_EVENTS)
export const loginLogStatusEnum = pgEnum('login_log_status', LOGIN_LOG_STATUSES)
export const noticeTypeEnum = pgEnum('notice_type', NOTICE_TYPES)
export const noticeStatusEnum = pgEnum('notice_status', NOTICE_STATUSES)
export const noticeTargetScopeEnum = pgEnum('notice_target_scope', NOTICE_TARGET_SCOPES)
export const notificationCategoryEnum = pgEnum('notification_category', NOTIFICATION_CATEGORIES)
export const webhookEventStatusEnum = pgEnum('webhook_event_status', WEBHOOK_EVENT_STATUSES)
export const aiConversationStatusEnum = pgEnum('ai_conversation_status', AI_CONVERSATION_STATUSES)
export const aiMessageRoleEnum = pgEnum('ai_message_role', AI_MESSAGE_ROLES)
export const aiMessageFinishReasonEnum = pgEnum(
  'ai_message_finish_reason',
  AI_MESSAGE_FINISH_REASONS,
)
export const aiToolRiskTierEnum = pgEnum('ai_tool_risk_tier', AI_TOOL_RISK_TIERS)
export const aiApprovalStatusEnum = pgEnum('ai_approval_status', AI_APPROVAL_STATUSES)
export const aiToolExecutionStatusEnum = pgEnum(
  'ai_tool_execution_status',
  AI_TOOL_EXECUTION_STATUSES,
)

/** 仅限数据库与异步任务域内部使用的状态枚举 */
export const idempotencyStatusEnum = pgEnum('idempotency_status', [
  'in_flight',
  'succeeded',
  'failed',
])

export { WEBHOOK_EVENT_STATUSES, type WebhookEventStatus } from '@verluma/contract/enums'

/** 幂等键状态常量元组（从 PG 枚举派生，供 `apps/api` 直接复用） */
export const IDEMPOTENCY_STATUSES = idempotencyStatusEnum.enumValues
export type IdempotencyStatus = (typeof IDEMPOTENCY_STATUSES)[number]
