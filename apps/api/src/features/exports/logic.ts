import { P, match } from 'ts-pattern'
import { z } from 'zod'

import { createRowMapper } from '#shared/row-types'
import { type DataScopePlan } from '#shared/scope-plan'
import {
  ExportJobSchema,
  CreateUsersExportInputSchema,
  USER_EXPORT_COLUMNS,
  type CreateUsersExportInput,
  type UserExportColumn,
  LoginLogEventSchema,
  LoginLogStatusSchema,
  ParamValueTypeSchema,
  RecordStatusSchema,
  UuidSchema,
  type ExportJobStatus,
  type ExportJobType,
  type ExportJob,
  type Permission,
} from '@verluma/contract'

export { buildUtf8BomCsv } from '#shared/csv'

/** 各导出任务类型对应的目标业务读权限（创建与 Worker 执行双端强制校验） */
export const EXPORT_JOB_READ_PERMISSION = {
  users: 'user:read',
  audit_logs: 'audit:read',
  dicts: 'dict:read',
  params: 'param:read',
  login_logs: 'audit:read',
} as const satisfies Record<ExportJobType, Permission>

const OptionalKeywordSchema = z.string().trim().min(1).max(128).optional().catch(undefined)

const DictsExportFilterSchema = z.object({
  status: RecordStatusSchema.optional().catch(undefined),
  keyword: OptionalKeywordSchema,
})

const ParamsExportFilterSchema = z.object({
  valueType: ParamValueTypeSchema.optional().catch(undefined),
  isPublic: z.boolean().optional().catch(undefined),
  keyword: OptionalKeywordSchema,
})

const AuditLogsExportFilterSchema = z.object({
  action: OptionalKeywordSchema,
  resourceType: OptionalKeywordSchema,
  traceId: OptionalKeywordSchema,
  keyword: OptionalKeywordSchema,
})

const UsersExportFilterSchema = z.object({
  departmentId: UuidSchema.optional().catch(undefined),
  status: RecordStatusSchema.optional().catch(undefined),
  keyword: OptionalKeywordSchema,
})

const LoginLogsExportFilterSchema = z.object({
  eventType: LoginLogEventSchema.optional().catch(undefined),
  status: LoginLogStatusSchema.optional().catch(undefined),
  keyword: OptionalKeywordSchema,
})

/** 按导出业务类型收窄后的强类型筛选计划（纯数据，交由 repo 投影为参数化 Drizzle 谓词） */
export type ParsedExportFilter =
  | { readonly kind: 'dicts'; readonly filter: z.infer<typeof DictsExportFilterSchema> }
  | { readonly kind: 'params'; readonly filter: z.infer<typeof ParamsExportFilterSchema> }
  | { readonly kind: 'audit_logs'; readonly filter: z.infer<typeof AuditLogsExportFilterSchema> }
  | { readonly kind: 'users'; readonly filter: z.infer<typeof UsersExportFilterSchema> }
  | { readonly kind: 'login_logs'; readonly filter: z.infer<typeof LoginLogsExportFilterSchema> }

/**
 * 纯函数核心：按业务类型白名单解析并清洗导出 `filters` 快照，非法或未知字段自动剥离。
 */
export function parseExportFilters(
  jobType: ExportJobType,
  rawFilters: Record<string, unknown> | null,
): ParsedExportFilter {
  const input = rawFilters ?? {}
  return match(jobType)
    .with('dicts', () => ({
      kind: 'dicts' as const,
      filter: DictsExportFilterSchema.parse(input),
    }))
    .with('params', () => ({
      kind: 'params' as const,
      filter: ParamsExportFilterSchema.parse(input),
    }))
    .with('audit_logs', () => ({
      kind: 'audit_logs' as const,
      filter: AuditLogsExportFilterSchema.parse(input),
    }))
    .with('users', () => ({
      kind: 'users' as const,
      filter: UsersExportFilterSchema.parse(input),
    }))
    .with('login_logs', () => ({
      kind: 'login_logs' as const,
      filter: LoginLogsExportFilterSchema.parse(input),
    }))
    .exhaustive()
}

/** 导出任务的原始投影行（不做表头拼装与展示格式化，时间保留 `Temporal.Instant` 交由纯核心统一序列化） */
interface DictsExportRow {
  readonly code: string
  readonly name: string
  readonly status: string
  readonly sortOrder: number
  readonly createdAt: Temporal.Instant
}

interface ParamsExportRow {
  readonly key: string
  readonly name: string
  readonly value: string
  readonly valueType: string
  readonly isPublic: boolean
}

interface AuditLogsExportRow {
  readonly actorName: string
  readonly action: string
  readonly resourceType: string
  readonly resourceId: string | null
  readonly traceId: string
  readonly createdAt: Temporal.Instant
}

interface UsersExportRow {
  readonly name: string
  readonly email: string | null
  readonly username: string | null
  readonly status: string
  readonly createdAt: Temporal.Instant
}

interface LoginLogsExportRow {
  readonly username: string
  readonly userName: string | null
  readonly eventType: string
  readonly status: string
  readonly failureReason: string | null
  readonly ipAddress: string | null
  readonly traceId: string
  readonly createdAt: Temporal.Instant
}

/** `repo.ts` 投影产出、`formatExportDataset()` 消费的带判别符数据集（纯数据，无展示语义） */
export type ExportDataset =
  | { readonly kind: 'dicts'; readonly rows: ReadonlyArray<DictsExportRow> }
  | { readonly kind: 'params'; readonly rows: ReadonlyArray<ParamsExportRow> }
  | { readonly kind: 'audit_logs'; readonly rows: ReadonlyArray<AuditLogsExportRow> }
  | { readonly kind: 'users'; readonly rows: ReadonlyArray<UsersExportRow> }
  | { readonly kind: 'login_logs'; readonly rows: ReadonlyArray<LoginLogsExportRow> }

export interface FormattedExportDataset {
  readonly headers: readonly string[]
  readonly rows: ReadonlyArray<readonly string[]>
}

/**
 * 纯函数核心：按业务类型穷尽映射为中文表头与单元格文本，
 * 统一完成时间字符串序列化与私有系统参数值脱敏，repo 只负责原始投影。
 */
const USER_EXPORT_HEADERS: Record<UserExportColumn, string> = {
  name: '姓名',
  email: '邮箱',
  username: '用户名',
  status: '状态',
  createdAt: '创建时间',
}

export function formatExportDataset(
  dataset: ExportDataset,
  columns: readonly UserExportColumn[] = USER_EXPORT_COLUMNS,
): FormattedExportDataset {
  return match(dataset)
    .with({ kind: 'dicts' }, ({ rows }) => ({
      headers: ['编码', '名称', '状态', '排序号', '创建时间'],
      rows: rows.map((row) => [
        row.code,
        row.name,
        row.status,
        String(row.sortOrder),
        row.createdAt.toString(),
      ]),
    }))
    .with({ kind: 'params' }, ({ rows }) => ({
      headers: ['参数键', '参数名', '值', '值类型', '公开'],
      rows: rows.map((row) => [
        row.key,
        row.name,
        // 私有系统参数值脱敏，防止跨权限窥探内部凭据/配置
        row.isPublic ? row.value : '[PRIVATE]',
        row.valueType,
        row.isPublic ? '是' : '否',
      ]),
    }))
    .with({ kind: 'audit_logs' }, ({ rows }) => ({
      headers: ['操作人', '动作', '资源类型', '资源ID', '追踪ID', '操作时间'],
      rows: rows.map((row) => [
        row.actorName,
        row.action,
        row.resourceType,
        row.resourceId ?? '',
        row.traceId,
        row.createdAt.toString(),
      ]),
    }))
    .with({ kind: 'users' }, ({ rows }) => ({
      headers: columns.map((column) => USER_EXPORT_HEADERS[column]),
      rows: rows.map((row) =>
        columns.map((column) => {
          const value = row[column]
          return value?.toString() ?? ''
        }),
      ),
    }))
    .with({ kind: 'login_logs' }, ({ rows }) => ({
      headers: ['登录账号', '用户姓名', '事件类型', '结果', '失败原因', 'IP地址', '追踪ID', '时间'],
      rows: rows.map((row) => [
        row.username,
        row.userName ?? '',
        row.eventType,
        row.status,
        row.failureReason ?? '',
        row.ipAddress ?? '',
        row.traceId,
        row.createdAt.toString(),
      ]),
    }))
    .exhaustive()
}

/** 纯函数核心：导出任务行 → 契约 DTO（时间统一转 ISO 8601 / null） */
const mapExportJob = createRowMapper(ExportJobSchema, ['completedAt', 'createdAt', 'updatedAt'])

const EXPORT_SCOPE_FIELD = '_exportScope'

const USER_EXPORT_COLUMNS_FIELD = '_userListColumns'
export const PROPOSAL_VERSION_FIELD = '_dictProposalVersion'
export const FULL_USER_EXPORT_VERSION_FIELD = '_approvalFullUserExportVersion'

export function recordUsersListExport(input: CreateUsersExportInput) {
  return { ...input.filters, [USER_EXPORT_COLUMNS_FIELD]: input.columns }
}

export function readUsersListExport(filters: ExportJob['filters'], format: ExportJob['format']) {
  if (!filters || !Object.hasOwn(filters, USER_EXPORT_COLUMNS_FIELD)) {
    return undefined
  }
  const { [EXPORT_SCOPE_FIELD]: _, [USER_EXPORT_COLUMNS_FIELD]: columns, ...selection } = filters
  return CreateUsersExportInputSchema.safeParse({ format, filters: selection, columns })
}

export function toExportJob(row: Parameters<typeof mapExportJob>[0]): ExportJob {
  if (
    !row.filters ||
    (!Object.hasOwn(row.filters, EXPORT_SCOPE_FIELD) &&
      !Object.hasOwn(row.filters, USER_EXPORT_COLUMNS_FIELD) &&
      !Object.hasOwn(row.filters, PROPOSAL_VERSION_FIELD) &&
      !Object.hasOwn(row.filters, FULL_USER_EXPORT_VERSION_FIELD))
  ) {
    return mapExportJob(row)
  }
  const {
    [EXPORT_SCOPE_FIELD]: _,
    [USER_EXPORT_COLUMNS_FIELD]: __,
    [FULL_USER_EXPORT_VERSION_FIELD]: _version,
    [PROPOSAL_VERSION_FIELD]: _proposal,
    ...filters
  } = row.filters
  const userList = readUsersListExport(row.filters, row.format)
  return mapExportJob({
    ...row,
    filters: Object.keys(filters).length > 0 ? filters : null,
    ...(userList?.success ? { columns: userList.data.columns } : {}),
  })
}

const ExportScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ALL') }),
  z.object({
    kind: z.literal('DEPT_SET'),
    departmentIds: z.array(UuidSchema),
    ownerId: UuidSchema,
  }),
  z.object({ kind: z.literal('DEPT'), departmentId: UuidSchema, ownerId: UuidSchema }),
  z.object({ kind: z.literal('SELF'), ownerId: UuidSchema }),
])

export function recordExportScope(filters: ExportJob['filters'], scope: DataScopePlan) {
  return { ...filters, [EXPORT_SCOPE_FIELD]: scope }
}

/** 重签时当前范围必须覆盖生成文件时使用的完整查询范围。 */
export function canDownloadExport(
  job: Pick<ExportJob, 'jobType' | 'filters'>,
  currentScope: DataScopePlan,
): boolean {
  if (job.jobType === 'dicts' || job.jobType === 'params' || currentScope.kind === 'ALL') {
    return true
  }

  // 受限用户下载时必须校验 Worker 冻结的范围快照。
  const recorded = ExportScopeSchema.safeParse(job.filters?.[EXPORT_SCOPE_FIELD])
  if (
    !recorded.success ||
    recorded.data.kind === 'ALL' ||
    recorded.data.ownerId !== currentScope.ownerId
  ) {
    return false
  }

  const departmentIds = (scope: Exclude<DataScopePlan, { kind: 'ALL' }>) =>
    match(scope)
      .with({ kind: 'DEPT_SET' }, (plan) => plan.departmentIds)
      .with({ kind: 'DEPT' }, (plan) => [plan.departmentId])
      .with({ kind: 'SELF' }, () => [])
      .exhaustive()
  const currentDepartments = new Set(departmentIds(currentScope))
  return departmentIds(recorded.data).every((id) => currentDepartments.has(id))
}

/** 导出任务状态机：尚可重试时退回 pending，成功与最终失败均不可再领取 */
const EXPORT_JOB_TRANSITIONS = {
  pending: ['running'],
  running: ['pending', 'succeeded', 'failed'],
  succeeded: [],
  failed: [],
} as const satisfies Record<ExportJobStatus, readonly ExportJobStatus[]>

/**
 * 列出允许跃迁到目标状态的前置状态。
 * Worker 抢占任务的条件原子 SQL 与壳层 `409` 判定共用本表，避免状态字符串两处漂移。
 */
export function exportJobSourcesFor(target: ExportJobStatus): readonly ExportJobStatus[] {
  const entries = Object.entries(EXPORT_JOB_TRANSITIONS) as Array<
    [ExportJobStatus, readonly ExportJobStatus[]]
  >
  return entries.filter(([, targets]) => targets.includes(target)).map(([from]) => from)
}

/** 导出任务下载资格决策（语义化 DU，避免壳层在 boolean 判断后二次断言 `resourceId`） */
export type ExportDownloadDecision =
  | { readonly kind: 'ready'; readonly resourceId: string }
  | {
      readonly kind: 'not_ready'
      readonly from: ExportJobStatus
      readonly to: 'succeeded'
    }

/**
 * 纯函数核心：仅 `succeeded` 且已登记产物资源的任务可签发下载预签名。
 */
export function evaluateExportJobDownload(
  job: Pick<ExportJob, 'status' | 'resourceId'>,
): ExportDownloadDecision {
  return match(job)
    .with({ status: 'succeeded', resourceId: P.string }, ({ resourceId }) => ({
      kind: 'ready' as const,
      resourceId,
    }))
    .otherwise(({ status }) => ({
      kind: 'not_ready' as const,
      from: status,
      to: 'succeeded' as const,
    }))
}
