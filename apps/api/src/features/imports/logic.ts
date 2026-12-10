import { P, match } from 'ts-pattern'
import { z } from 'zod'

import { createRowMapper } from '#shared/row-types'
import {
  EmailSchema,
  ImportJobSchema,
  PasswordSchema,
  RecordStatusSchema,
  UsernameSchema,
  USER_IMPORT_FIELDS,
  USER_IMPORT_HEADERS,
  type UserImportIssue,
  type ImportJob,
  type ImportJobStatus,
  type ImportJobType,
  type Permission,
  type RecordStatus,
} from '@verluma/contract'

/** 各导入任务类型对应的目标业务写权限（创建与 Worker 执行双端强制校验） */
export const IMPORT_JOB_WRITE_PERMISSION = {
  users: 'user:write',
} as const satisfies Record<ImportJobType, Permission>

/** 纯函数核心：导入任务行 → 契约 DTO（时间统一转 ISO 8601 / null） */
const mapImportJob = createRowMapper(ImportJobSchema, ['completedAt', 'createdAt', 'updatedAt'])
export function toImportJob(
  row: Parameters<typeof mapImportJob>[0] & {
    readonly validation?: { readonly accepted: readonly number[] } | null
  },
) {
  return mapImportJob({
    ...row,
    ...(row.validation ? { validatedRows: row.validation.accepted.length } : {}),
  })
}

/**
 * 导入任务状态机：`pending -> running -> succeeded | partial_failed | failed`。
 * 逐行事务提交后任务不可再次从 `failed` 回卷到 `running`，避免 Hatchet 重试或重复派发
 * 从第 1 行开始整批重跑，导致已提交行重复写入；失败后必须由用户重新发起新任务。
 */
const IMPORT_JOB_TRANSITIONS = {
  pending: ['running'],
  running: ['succeeded', 'partial_failed', 'failed'],
  failed: [],
  succeeded: [],
  partial_failed: [],
} as const satisfies Record<ImportJobStatus, readonly ImportJobStatus[]>

/**
 * 列出允许跃迁到目标状态的前置状态。
 * Worker 抢占任务的条件原子 SQL 与壳层 `409` 判定共用本表，避免状态字符串两处漂移。
 */
export function importJobSourcesFor(target: ImportJobStatus): readonly ImportJobStatus[] {
  const entries = Object.entries(IMPORT_JOB_TRANSITIONS) as Array<
    [ImportJobStatus, readonly ImportJobStatus[]]
  >
  return entries.filter(([, targets]) => targets.includes(target)).map(([from]) => from)
}

/** 导入错误报告下载资格决策（语义化 DU，避免壳层在 boolean 判断后二次断言 `resourceId`） */
export type ImportErrorReportDecision =
  | { readonly kind: 'ready'; readonly resourceId: string }
  | { readonly kind: 'no_error_report' }

/**
 * 纯函数核心：仅当任务已登记错误报告资源时才允许签发下载预签名。
 */
export function evaluateImportErrorReportDownload(
  job: Pick<ImportJob, 'errorResourceId'>,
): ImportErrorReportDecision {
  return match(job)
    .with({ errorResourceId: P.string }, ({ errorResourceId }) => ({
      kind: 'ready' as const,
      resourceId: errorResourceId,
    }))
    .otherwise(() => ({ kind: 'no_error_report' as const }))
}

export { USER_IMPORT_HEADERS } from '@verluma/contract'

export const IMPORT_SOURCE_TICKET_TTL_MINUTES = 15

/** 模板中初始密码所在列索引（生成错误报告时需清空以保护敏感凭据） */
const PASSWORD_COLUMN_INDEX = 3

/** 单行用户导入解析结果（已通过 Zod 强校验并完成角色编码拆分去重） */
export interface ParsedUserImportRow {
  readonly username: string
  readonly name: string
  readonly email: string | null
  readonly password: string
  readonly departmentCode: string
  readonly roleCodes: readonly string[]
  readonly status: RecordStatus
}

/** 校验失败的单行记录（携带原始行以生成错误报告） */
export interface ImportFailedRow extends UserImportIssue {
  readonly ok: false
  readonly rawRow: readonly string[]
}

export type UserImportRowValidationResult =
  | { readonly ok: true; readonly data: ParsedUserImportRow }
  | ImportFailedRow

const UserImportRowSchema = z.object({
  username: UsernameSchema,
  name: z.string().trim().min(1, '姓名不能为空').max(100, '姓名长度不能超过 100 个字符'),
  email: EmailSchema.nullable(),
  password: PasswordSchema,
  departmentCode: z.string().trim().max(64, '部门编码长度不能超过 64 个字符'),
  roleCodes: z.string().max(1024, '角色编码列表过长'),
  status: RecordStatusSchema,
})

/**
 * 纯函数核心：校验单行用户导入数据。
 * 逐列按契约原语（用户名 / 邮箱 / 密码 / 启停状态）验证，失败时返回首个中文错误原因。
 */
export function validateUserImportRow(
  rawRow: readonly string[],
  rowNumber: number,
  requireDepartment = true,
): UserImportRowValidationResult {
  const parsed = UserImportRowSchema.safeParse({
    username: rawRow[0] ?? '',
    name: rawRow[1] ?? '',
    email: rawRow[2]?.trim() || null,
    password: rawRow[3] ?? '',
    departmentCode: rawRow[4] ?? '',
    roleCodes: rawRow[5] ?? '',
    status: rawRow[6] ?? '',
  })
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const field = USER_IMPORT_FIELDS.find((field) => field === issue?.path[0]) ?? 'username'
    return { ok: false, rowNumber, rawRow, field, reason: issue?.message ?? '数据格式校验失败' }
  }
  if (requireDepartment && !parsed.data.departmentCode) {
    return { ok: false, rowNumber, rawRow, field: 'departmentCode', reason: '部门编码不能为空' }
  }
  const roleCodes = [
    ...new Set(
      parsed.data.roleCodes
        .split(',')
        .map((code) => code.trim())
        .filter((code) => code.length > 0),
    ),
  ]
  if (roleCodes.length > 100) {
    return {
      ok: false,
      rowNumber,
      rawRow,
      field: 'roleCodes',
      reason: '每个用户最多分配 100 个角色',
    }
  }
  return {
    ok: true,
    data: {
      username: parsed.data.username,
      name: parsed.data.name,
      email: parsed.data.email,
      password: parsed.data.password,
      departmentCode: parsed.data.departmentCode,
      roleCodes,
      status: parsed.data.status,
    },
  }
}

export interface ImportErrorReportDataset {
  readonly headers: readonly string[]
  readonly rows: ReadonlyArray<readonly string[]>
}

/**
 * 纯函数核心：把失败行拼装为错误报告数据集。
 * 初始密码列统一清空，避免敏感凭据随错误报告二次外泄。
 */
export function buildImportErrorReportDataset(
  failedRows: readonly Omit<ImportFailedRow, 'field'>[],
): ImportErrorReportDataset {
  const headers = [...USER_IMPORT_HEADERS, '行号', '错误原因']
  const rows = failedRows.map((failed) => {
    const cells = USER_IMPORT_HEADERS.map((_, index) =>
      index === PASSWORD_COLUMN_INDEX ? '' : (failed.rawRow[index] ?? ''),
    )
    return [...cells, String(failed.rowNumber), failed.reason]
  })
  return { headers, rows }
}

/**
 * 纯函数核心：根据总行数、成功行数与失败行数推导导入任务终态。
 */
export function resolveImportFinalStatus(
  totalRows: number,
  successRows: number,
  failedRows: number,
): 'succeeded' | 'partial_failed' | 'failed' {
  if (failedRows === 0) {
    return 'succeeded'
  }
  if (successRows === 0 || totalRows === 0) {
    return 'failed'
  }
  return 'partial_failed'
}

/** 表头校验决策（语义化 DU）：通过 / 携带中文原因的不匹配 */
export type ImportHeaderValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

/**
 * 纯函数核心：校验导入文件表头是否与系统模板严格一致（逐列 trim 后比对）。
 * 行内错位（如把初始密码填到别的列）会在进入逐行校验前被拦截，
 * 从而避免生成可能夹带明文密码的错误报告。
 */
export function validateUserImportHeaders(
  headers: readonly string[],
): ImportHeaderValidationResult {
  const normalized = headers.map((header) => header.trim())
  // 允许解析器在末尾补齐的空列，仅移除尾部连续空表头后再比对
  while (
    normalized.length > USER_IMPORT_HEADERS.length &&
    normalized[normalized.length - 1] === ''
  ) {
    normalized.pop()
  }
  if (normalized.length !== USER_IMPORT_HEADERS.length) {
    return { ok: false, reason: '导入模板表头列数与系统模板不一致，请下载最新模板后重试' }
  }
  for (let index = 0; index < USER_IMPORT_HEADERS.length; index += 1) {
    if (normalized[index] !== USER_IMPORT_HEADERS[index]) {
      return { ok: false, reason: '导入模板表头与系统模板不一致，请下载最新模板后重试' }
    }
  }
  return { ok: true }
}

/** 导入源文件类型校验决策（语义化 DU） */
export type ImportFileTypeDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

/**
 * 纯函数核心：校验导入源文件扩展名与 MIME 类型是否受支持且相互匹配。
 * 支持 `.xlsx` / `.csv`，并容忍浏览器上传时常见的 `application/octet-stream` 通用类型。
 */
export function evaluateImportFileType(filename: string, mimeType: string): ImportFileTypeDecision {
  const lowerName = filename.toLowerCase()
  const lowerMime = mimeType.toLowerCase()
  const isCsv = lowerName.endsWith('.csv')
  const isXlsx = lowerName.endsWith('.xlsx')
  if (!isCsv && !isXlsx) {
    return { ok: false, reason: '仅支持 .xlsx 或 .csv 格式的导入文件' }
  }
  const isGenericMime = lowerMime === 'application/octet-stream'
  const mimeMatches = isCsv
    ? lowerMime.includes('csv') || lowerMime === 'text/plain' || isGenericMime
    : lowerMime.includes('spreadsheetml') ||
      lowerMime === 'application/vnd.ms-excel' ||
      isGenericMime
  if (!mimeMatches) {
    return { ok: false, reason: '导入文件的 MIME 类型与扩展名不匹配' }
  }
  return { ok: true }
}
