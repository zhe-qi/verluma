import { z } from 'zod'

import { createRowMapper } from '#shared/row-types'
import { spreadsheetFormats } from '#shared/spreadsheet-formats'
import { transitionSources } from '#shared/transition-sources'
import {
  EmailSchema,
  ExportFileFormatSchema,
  ImportJobSchema,
  PasswordSchema,
  RecordStatusSchema,
  UsernameSchema,
  USER_IMPORT_FIELDS,
  USER_IMPORT_HEADERS,
  type ExportFileFormat,
  type UserImportIssue,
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
export const toImportJob = createRowMapper(ImportJobSchema, [
  'completedAt',
  'deadlineAt',
  'createdAt',
  'updatedAt',
])

export function importFormat(filename: string) {
  const name = filename.toLowerCase()
  return name.endsWith('.csv') ? 'csv' : name.endsWith('.xlsx') ? 'xlsx' : undefined
}

// 旧任务固定生成 XLSX。新任务受理时将报告格式与安全预算一同绑定，重试不再选择格式。
const reportPolicy = z.looseObject({ reportFormat: ExportFileFormatSchema.default('xlsx') })
export function importPolicy(policy: unknown) {
  const parsed = reportPolicy.safeParse(policy)
  if (!parsed.success) {
    return
  }
  const { reportFormat, ...budget } = parsed.data
  return { reportFormat, budget }
}

export const IMPORT_PROTOCOL_VERSION = 1
export const IMPORT_ATTEMPT_LIMIT = 3

/** 只有活动状态可以转移。重新入队仍需原阶段和本次独立领取标识。 */
const IMPORT_JOB_TRANSITIONS = {
  pending: ['running', 'partial_failed', 'failed'],
  running: ['pending', 'succeeded', 'partial_failed', 'failed'],
  failed: [],
  succeeded: [],
  partial_failed: [],
} as const satisfies Record<ImportJobStatus, readonly ImportJobStatus[]>

/**
 * 列出允许跃迁到目标状态的前置状态。
 * Worker 抢占任务的条件原子 SQL 与壳层 `409` 判定共用本表，避免状态字符串两处漂移。
 */
export function importJobSourcesFor(target: ImportJobStatus): readonly ImportJobStatus[] {
  return transitionSources(IMPORT_JOB_TRANSITIONS, target)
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

/** 失败记录只能携带位置、列与固定原因。报告另行重读私有快照。 */
interface ImportFailedRow extends Pick<UserImportIssue, 'field' | 'rowNumber' | 'reason'> {
  readonly ok: false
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
    return {
      ok: false,
      rowNumber,
      field,
      reason:
        field === 'password'
          ? '初始密码须为 15 至 128 个字符，请避开常见、公开示例或已泄露的密码'
          : USER_IMPORT_HEADERS[USER_IMPORT_FIELDS.indexOf(field)] + '格式或长度不符合要求',
    }
  }
  if (requireDepartment && !parsed.data.departmentCode) {
    return { ok: false, rowNumber, field: 'departmentCode', reason: '部门编码不能为空' }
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

// 与 Go 写端一致，Excelize v2.11.1 会吞掉这类字面量。前缀中的 x 必须是小写。
const SURROGATE_LITERAL = /_x[Dd][89A-Fa-f][0-9A-Fa-f]{2}_/u

// XML 1.0 仅允许制表、回车和换行这三种 C0 控制字符。使用 UTF-16 代码单元匹配 XLSX 容量。
export function invalidReportCell(cell: string) {
  if (cell.length > 32767 || !cell.isWellFormed() || SURROGATE_LITERAL.test(cell)) {
    return true
  }
  let lines = 0
  for (let index = 0; index < cell.length; index++) {
    const code = cell.charCodeAt(index)
    if (code === 10) {
      if (++lines > 253) {
        return true
      }
    } else if ((code < 32 && code !== 9 && code !== 13) || code >= 0xfffe) {
      return true
    }
  }
  return false
}

/**
 * 列错位或整行无法无损表示时仅记录位置和问题，不将任何字段投影到失败行。
 * XLSX 单元格限制使用 UTF-16 代码单元，换行限制独立计算。
 */
export function projectFailureRow(fields: readonly string[]) {
  if (fields.length !== USER_IMPORT_HEADERS.length || fields.some(invalidReportCell)) {
    return null
  }
  return fields.map((cell, index) => (index === PASSWORD_COLUMN_INDEX ? '' : cell))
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

/** 非标准 Excel 按模板字段顺序记录源列下标，不保留上传的标题或单元格内容。 */
export type ImportHeaderValidationResult =
  | { readonly ok: true; readonly columnOrder?: number[] }
  | { readonly ok: false; readonly reason: string }

const aliases: Record<(typeof USER_IMPORT_FIELDS)[number], string[]> = {
  username: ['账号', '帐号', '登录名', '登录账号', '用户账号', 'login', 'login name', 'account'],
  name: ['用户姓名', '真实姓名', '员工姓名', 'full name', 'display name'],
  email: ['电子邮箱', '电子邮件', '邮箱地址', '工作邮箱', 'email address'],
  password: ['密码', '初始口令', '登录密码', 'initial password'],
  departmentCode: ['部门代码', '所属部门编码', 'dept code'],
  roleCodes: ['角色编码', '角色代码', '角色编码列表', 'role code'],
  status: ['状态', '用户状态', '账号状态', 'account status'],
}

function headerKey(value: string) {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_-]+/gu, '')
}

const headerKeys = USER_IMPORT_FIELDS.map((field, index) =>
  [USER_IMPORT_HEADERS[index]!, field, ...aliases[field]].map(headerKey),
)

// 仅容许长英文标题的一次增、删或替换。短词和密码、授权、状态列必须明确命中。
function withinOneEdit(left: string, right: string) {
  if (Math.abs(left.length - right.length) > 1) {
    return false
  }
  let i = 0
  while (i < left.length && left[i] === right[i]) {
    i++
  }
  return (
    left.slice(i + Number(left.length >= right.length)) ===
    right.slice(i + Number(right.length >= left.length))
  )
}

function matchColumn(header: string) {
  if (header.length > 100) {
    return -1
  }
  const key = headerKey(header)
  const exact = headerKeys.findIndex((keys) => keys.includes(key))
  if (exact >= 0 || !/^[a-z]{7,}$/u.test(key)) {
    return exact
  }
  const candidates = USER_IMPORT_FIELDS.flatMap((field, index) =>
    (field === 'username' || field === 'name' || field === 'email') &&
    headerKeys[index]!.some((alias) => alias.length >= 8 && withinOneEdit(key, alias))
      ? [index]
      : [],
  )
  return candidates.length === 1 ? candidates[0]! : -1
}

export const INVALID_IMPORT_HEADERS =
  '无法唯一匹配导入表头，请检查模板七列是否齐全、重复或名称不明确'

export function validateUserImportHeaders(
  headers: readonly string[],
  format: ExportFileFormat,
): ImportHeaderValidationResult {
  const normalized = headers.map((header) => header.trim())
  while (
    format === 'xlsx' &&
    normalized.length > USER_IMPORT_HEADERS.length &&
    normalized.at(-1) === ''
  ) {
    normalized.pop()
  }
  if (normalized.length !== USER_IMPORT_HEADERS.length) {
    return { ok: false, reason: INVALID_IMPORT_HEADERS }
  }
  if (normalized.every((header, index) => header === USER_IMPORT_HEADERS[index])) {
    return { ok: true }
  }
  if (format === 'csv') {
    return { ok: false, reason: 'CSV 表头与系统模板不一致，请按模板顺序填写' }
  }
  const columns = normalized.map(matchColumn)
  if (columns.includes(-1) || new Set(columns).size !== columns.length) {
    return { ok: false, reason: INVALID_IMPORT_HEADERS }
  }
  return { ok: true, columnOrder: USER_IMPORT_FIELDS.map((_, index) => columns.indexOf(index)) }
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
  const format = importFormat(filename)
  const lowerMime = mimeType.toLowerCase()
  if (!format) {
    return { ok: false, reason: '仅支持 .xlsx 或 .csv 格式的导入文件' }
  }
  const isGenericMime = lowerMime === 'application/octet-stream'
  const mimeMatches =
    format === 'csv'
      ? [spreadsheetFormats.csv.mimeType, 'application/csv'].includes(lowerMime) ||
        lowerMime === 'text/plain' ||
        isGenericMime
      : lowerMime === spreadsheetFormats.xlsx.mimeType ||
        lowerMime === 'application/vnd.ms-excel' ||
        isGenericMime
  if (!mimeMatches) {
    return { ok: false, reason: '导入文件的 MIME 类型与扩展名不匹配' }
  }
  return { ok: true }
}
