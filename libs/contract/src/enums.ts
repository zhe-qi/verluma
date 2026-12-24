import { z } from 'zod'

import { CONTRACT_SCOPES, type ContractScope } from '#scopes'

/** 排序方向枚举 */
export const SORT_ORDERS = ['asc', 'desc'] as const
export const SortOrderSchema = z
  .enum(SORT_ORDERS)
  .meta({ description: '排序方向枚举（asc / desc）' })
export type SortOrder = z.infer<typeof SortOrderSchema>

/** 通用启停状态枚举 */
export const RECORD_STATUSES = ['active', 'disabled'] as const
export const RecordStatusSchema = z
  .enum(RECORD_STATUSES)
  .meta({ description: '通用启停状态枚举（active / disabled）' })
export type RecordStatus = z.infer<typeof RecordStatusSchema>

/** 系统参数值类型枚举 */
export const PARAM_VALUE_TYPES = ['string', 'number', 'boolean', 'json'] as const
export const ParamValueTypeSchema = z
  .enum(PARAM_VALUE_TYPES)
  .meta({ description: '系统参数值类型枚举（string / number / boolean / json）' })
export type ParamValueType = z.infer<typeof ParamValueTypeSchema>

/** 行级数据权限范围枚举（单租户默认 + 部门树可见性） */
export const DATA_SCOPE_TYPES = [
  'ALL',
  'DEPT_AND_CHILDREN',
  'DEPT_ONLY',
  'CUSTOM',
  'SELF_ONLY',
] as const
export const DataScopeTypeSchema = z.enum(DATA_SCOPE_TYPES).meta({
  description: '行级数据权限范围枚举（ALL / DEPT_AND_CHILDREN / DEPT_ONLY / CUSTOM / SELF_ONLY）',
})
export type DataScopeType = z.infer<typeof DataScopeTypeSchema>

/** 对象存储资源访问可见性枚举 */
export const RESOURCE_VISIBILITIES = ['private', 'public'] as const
export const ResourceVisibilitySchema = z
  .enum(RESOURCE_VISIBILITIES)
  .meta({ description: '对象存储资源可见性枚举（private / public）' })
export type ResourceVisibility = z.infer<typeof ResourceVisibilitySchema>

/** 对象存储资源上传状态枚举 */
export const RESOURCE_UPLOAD_STATUSES = ['pending', 'uploaded'] as const
export const ResourceUploadStatusSchema = z
  .enum(RESOURCE_UPLOAD_STATUSES)
  .meta({ description: '对象存储资源上传状态枚举（pending / uploaded）' })
export type ResourceUploadStatus = z.infer<typeof ResourceUploadStatusSchema>

/** 存量内置文件用途；新增模块使用带模块名前缀的用途。 */
export const RESOURCE_PURPOSES = [
  'general',
  'avatar',
  'export_artifact',
  'import_source',
  'import_error_report',
] as const
export const ResourcePurposeSchema = z
  .union([
    z.enum(RESOURCE_PURPOSES),
    z.templateLiteral([
      z.string().regex(/^[a-z][a-z0-9_-]*$/),
      '.',
      z.string().regex(/^[a-z][a-z0-9_-]*$/),
    ]),
  ])
  .meta({ description: '文件的内置用途或模块用途（模块名.用途名）' })
export type ResourcePurpose = z.infer<typeof ResourcePurposeSchema>

/** 异步导出任务调用来源枚举 */
export const EXPORT_JOB_SOURCES = ['admin', 'a2a'] as const
export const ExportJobSourceSchema = z
  .enum(EXPORT_JOB_SOURCES)
  .meta({ description: '异步导出任务调用来源枚举（admin / a2a）' })
export type ExportJobSource = z.infer<typeof ExportJobSourceSchema>

/** 对象存储资源预签名下载处置方式枚举 */
export const RESOURCE_DOWNLOAD_DISPOSITIONS = ['inline', 'attachment'] as const
export const ResourceDownloadDispositionSchema = z
  .enum(RESOURCE_DOWNLOAD_DISPOSITIONS)
  .meta({ description: '对象存储资源预签名下载处置方式枚举（inline / attachment）' })
export type ResourceDownloadDisposition = z.infer<typeof ResourceDownloadDispositionSchema>

/** 异步导出任务状态枚举 */
export const EXPORT_JOB_STATUSES = ['pending', 'running', 'succeeded', 'failed'] as const
export const ExportJobStatusSchema = z
  .enum(EXPORT_JOB_STATUSES)
  .meta({ description: '异步导出任务状态枚举' })
export type ExportJobStatus = z.infer<typeof ExportJobStatusSchema>

/** 数据导出文件格式枚举 */
export const EXPORT_FILE_FORMATS = ['csv', 'xlsx'] as const
export const ExportFileFormatSchema = z
  .enum(EXPORT_FILE_FORMATS)
  .meta({ description: '数据导出文件格式枚举（csv / xlsx）' })
export type ExportFileFormat = z.infer<typeof ExportFileFormatSchema>

/** 异步导入任务状态枚举 */
export const IMPORT_JOB_STATUSES = [
  'pending',
  'running',
  'succeeded',
  'partial_failed',
  'failed',
] as const
export const ImportJobStatusSchema = z
  .enum(IMPORT_JOB_STATUSES)
  .meta({ description: '异步导入任务状态枚举' })
export type ImportJobStatus = z.infer<typeof ImportJobStatusSchema>

/** 登录日志事件类型枚举 */
export const LOGIN_LOG_EVENTS = [
  'login_success',
  'login_failed',
  'account_disabled',
  'account_locked',
  'session_revoked',
  'logout',
] as const
export const LoginLogEventSchema = z
  .enum(LOGIN_LOG_EVENTS)
  .meta({ description: '登录日志事件类型枚举' })
export type LoginLogEvent = z.infer<typeof LoginLogEventSchema>

/** 登录日志成败状态枚举 */
export const LOGIN_LOG_STATUSES = ['success', 'failed'] as const
export const LoginLogStatusSchema = z
  .enum(LOGIN_LOG_STATUSES)
  .meta({ description: '登录日志成败状态枚举（success / failed）' })
export type LoginLogStatus = z.infer<typeof LoginLogStatusSchema>

/** 系统公告类型枚举 */
export const NOTICE_TYPES = ['announcement', 'maintenance', 'security'] as const
export const NoticeTypeSchema = z
  .enum(NOTICE_TYPES)
  .meta({ description: '系统公告类型枚举（announcement / maintenance / security）' })
export type NoticeType = z.infer<typeof NoticeTypeSchema>

/** 系统公告发布状态枚举 */
export const NOTICE_STATUSES = ['draft', 'published', 'revoked'] as const
export const NoticeStatusSchema = z
  .enum(NOTICE_STATUSES)
  .meta({ description: '系统公告状态枚举（draft / published / revoked）' })
export type NoticeStatus = z.infer<typeof NoticeStatusSchema>

/** 系统公告可见受众范围枚举 */
export const NOTICE_TARGET_SCOPES = ['all', 'departments', 'roles'] as const
export const NoticeTargetScopeSchema = z
  .enum(NOTICE_TARGET_SCOPES)
  .meta({ description: '系统公告受众范围枚举（all / departments / roles）' })
export type NoticeTargetScope = z.infer<typeof NoticeTargetScopeSchema>

/** 个人站内信业务分类枚举 */
export const NOTIFICATION_CATEGORIES = ['system', 'export', 'import', 'security'] as const
export const NotificationCategorySchema = z
  .enum(NOTIFICATION_CATEGORIES)
  .meta({ description: '个人站内信分类枚举（system / export / import / security）' })
export type NotificationCategory = z.infer<typeof NotificationCategorySchema>

/** 第三方 Webhook 回调事件处理状态枚举 */
export const WEBHOOK_EVENT_STATUSES = ['received', 'processing', 'processed', 'failed'] as const
export const WebhookEventStatusSchema = z.enum(WEBHOOK_EVENT_STATUSES).meta({
  description: '第三方 Webhook 事件处理状态枚举（received / processing / processed / failed）',
})
export type WebhookEventStatus = z.infer<typeof WebhookEventStatusSchema>

export const AI_CONVERSATION_STATUSES = ['active', 'archived'] as const
export const AiConversationStatusSchema = z
  .enum(AI_CONVERSATION_STATUSES)
  .meta({ description: 'AI 会话状态' })

export const AI_MESSAGE_ROLES = ['user', 'assistant', 'system'] as const
export const AiMessageRoleSchema = z.enum(AI_MESSAGE_ROLES).meta({ description: 'AI 消息角色' })

export const AI_MESSAGE_FINISH_REASONS = [
  'stop',
  'tool_calls',
  'length',
  'content_filter',
  'aborted',
  'error',
] as const
export const AiMessageFinishReasonSchema = z
  .enum(AI_MESSAGE_FINISH_REASONS)
  .meta({ description: 'AI 消息结束原因' })

export const AI_TOOL_RISK_TIERS = ['read', 'client', 'preference', 'write'] as const
export const AiToolRiskTierSchema = z
  .enum(AI_TOOL_RISK_TIERS)
  .meta({ description: 'AI 工具风险级别' })

export const AI_APPROVAL_STATUSES = [
  'not_required',
  'pending',
  'approved',
  'rejected',
  'expired',
] as const
export const AiApprovalStatusSchema = z
  .enum(AI_APPROVAL_STATUSES)
  .meta({ description: 'AI 工具审批状态' })

export const AI_TOOL_EXECUTION_STATUSES = [
  'pending',
  'running',
  'succeeded',
  'failed',
  'cancelled',
] as const
export const AiToolExecutionStatusSchema = z
  .enum(AI_TOOL_EXECUTION_STATUSES)
  .meta({ description: 'AI 工具执行状态' })

/** 契约作用域枚举（单一真理源来自 `#scopes` 的 `CONTRACT_SCOPES`） */
export const ContractScopeSchema = z
  .enum(CONTRACT_SCOPES)
  .meta({ description: '契约作用域枚举（值域由 SCOPE_DEFINITIONS 动态派生）' })
export type { ContractScope }
