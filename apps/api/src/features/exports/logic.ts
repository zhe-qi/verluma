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

// 普通任务可在同一次领取内准备并发布，审批任务必须额外领取一次。累计次数保留用于追踪。
export const EXPORT_ATTEMPT_LIMIT = 6
export const APPROVED_EXPORT_ATTEMPT_LIMIT = EXPORT_ATTEMPT_LIMIT + 1

export function exportAttemptLimit(job: { approvalId: string | null }) {
  return job.approvalId === null ? EXPORT_ATTEMPT_LIMIT : APPROVED_EXPORT_ATTEMPT_LIMIT
}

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

const USER_EXPORT_HEADERS: Record<UserExportColumn, string> = {
  name: '姓名',
  email: '邮箱',
  username: '用户名',
  status: '状态',
  createdAt: '创建时间',
}

export function exportHeaders(
  kind: ExportJobType,
  columns: readonly UserExportColumn[] = USER_EXPORT_COLUMNS,
): string[] {
  return match(kind)
    .with('dicts', () => ['编码', '名称', '状态', '排序号', '创建时间'])
    .with('params', () => ['参数键', '参数名', '值', '值类型', '公开'])
    .with('audit_logs', () => ['操作人', '动作', '资源类型', '资源ID', '追踪ID', '操作时间'])
    .with('users', () => columns.map((column) => USER_EXPORT_HEADERS[column]))
    .with('login_logs', () => [
      '登录账号',
      '用户姓名',
      '事件类型',
      '结果',
      '失败原因',
      'IP地址',
      '追踪ID',
      '时间',
    ])
    .exhaustive()
}

/** 纯函数核心：导出任务行 → 契约 DTO（时间统一转 ISO 8601 / null） */
const mapExportJob = createRowMapper(ExportJobSchema, [
  'completedAt',
  'createdAt',
  'updatedAt',
  'deadlineAt',
])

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
  const {
    [EXPORT_SCOPE_FIELD]: _,
    [FULL_USER_EXPORT_VERSION_FIELD]: _approval,
    [USER_EXPORT_COLUMNS_FIELD]: columns,
    ...selection
  } = filters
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

const ExportScopeSchema = z.strictObject({
  version: z.literal(2),
  plan: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('ALL') }),
    z.strictObject({
      kind: z.literal('DEPT_SET'),
      departmentIds: z.array(UuidSchema),
      ownerId: UuidSchema,
    }),
    z.strictObject({ kind: z.literal('DEPT'), departmentId: UuidSchema, ownerId: UuidSchema }),
    z.strictObject({ kind: z.literal('SELF'), ownerId: UuidSchema }),
  ]),
})

export function recordExportScope(filters: ExportJob['filters'], scope: DataScopePlan) {
  return { ...filters, [EXPORT_SCOPE_FIELD]: { version: 2, plan: scope } }
}

/** 受理后扩权也不得扩大已申请的数据集。生成、发布与签发均复核当前授权能覆盖原计划。 */
export function authorizedExportScope(
  job: Pick<ExportJob, 'jobType' | 'filters'>,
  currentScope: DataScopePlan,
): DataScopePlan | null {
  if (currentScope.kind === 'NONE') {
    return null
  }
  // 租户全局配置沿用配置读取授权，没有按部门或本人划分的数据集。
  if (job.jobType === 'dicts' || job.jobType === 'params') {
    return { kind: 'ALL' }
  }

  const recorded = ExportScopeSchema.safeParse(job.filters?.[EXPORT_SCOPE_FIELD]).data?.plan
  if (!recorded) {
    return null
  }
  if (currentScope.kind === 'ALL') {
    return recorded
  }
  if (recorded.kind === 'ALL' || recorded.ownerId !== currentScope.ownerId) {
    return null
  }

  const departmentIds = (scope: Exclude<DataScopePlan, { kind: 'ALL' | 'NONE' }>) =>
    match(scope)
      .with({ kind: 'DEPT_SET' }, (plan) => plan.departmentIds)
      .with({ kind: 'DEPT' }, (plan) => [plan.departmentId])
      .with({ kind: 'SELF' }, () => [])
      .exhaustive()
  const currentDepartments = new Set(departmentIds(currentScope))
  return departmentIds(recorded).every((id) => currentDepartments.has(id)) ? recorded : null
}

export function canDownloadExport(
  job: Pick<ExportJob, 'jobType' | 'filters'>,
  currentScope: DataScopePlan,
): boolean {
  return authorizedExportScope(job, currentScope) !== null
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
