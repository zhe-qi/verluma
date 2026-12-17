import { createHash, randomUUID } from 'node:crypto'

import { Cause, Clock, Effect, Exit, Option } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { HatchetService, defineTaskDescriptor } from '#infra/hatchet.layer'
import { InboxService } from '#infra/inbox.layer'
import { recordWorkflowIntents } from '#infra/outbox'
import { buildStyledXlsx, parseSpreadsheetBuffer } from '#infra/spreadsheet'
import { StorageService, createStorageObjectKey, normalizeObjectEtag } from '#infra/storage.layer'
import { buildUtf8BomCsv } from '#shared/csv'
import { currentInstant } from '#shared/current-instant'
import { authorizeAction, toAuthzPrincipalSlice, type AuthenticatedUser } from '#shared/data-scope'
import { appError, isAppErrorLike, AppError } from '#shared/errors'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor } from '#shared/request-context'
import { createRowAccessCheck, evaluateGrantAuthority, prepareGrantActor } from '#shared/scope-plan'
import { SseHubService } from '#shared/sse-hub'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  IMPORT_MAX_FILE_BYTES,
  IMPORT_MAX_ROWS,
  USER_IMPORT_FIELDS,
  USER_IMPORT_HEADERS,
  UserImportIssueSchema,
  buildOffsetPage,
  type CreateImportJobInput,
  type DownloadImportTemplateInput,
  type ListImportJobsInput,
  type PresignImportUploadInput,
  type UserImportIssue,
  type ValidateImportSourceInput,
} from '@verluma/contract'

import { scopeStrategy } from '../../composition/scope-strategy.gen.ts'
import { compensateUnregisteredObject } from '../resources/service.ts'
import { deleteQueuedObjectImmediately } from '../resources/tasks.ts'
import { prepareUserProvisioning } from '../users/provisioning.ts'
import {
  IMPORT_JOB_WRITE_PERMISSION,
  IMPORT_SOURCE_TICKET_TTL_MINUTES,
  buildImportErrorReportDataset,
  evaluateImportErrorReportDownload,
  evaluateImportFileType,
  resolveImportFinalStatus,
  toImportJob,
  validateUserImportHeaders,
  validateUserImportRow,
  type ImportFailedRow,
  type ParsedUserImportRow,
} from './logic.ts'
import {
  claimImportJobAtomicRepo,
  claimImportSourceTicketAtomicRepo,
  completeImportJobRepo,
  createImportJobRepo,
  createImportSourceTicketRepo,
  failImportJobRepo,
  failStuckRunningImportJobsRepo,
  findImportJobByIdRepo,
  findImportJobByReportIdRepo,
  reapExpiredImportSourcesRepo,
  findImportResourceRepo,
  findStalePendingImportJobsRepo,
  importConflictField,
  incrementImportSuccessRepo,
  insertImportedUserRepo,
  inspectImportSourceTicketRepo,
  listImportJobsRepo,
  lockActiveImportDepartmentRepo,
  loadActiveImportRolesRepo,
  findActiveImportDepartmentsRepo,
  findExistingImportUsersRepo,
  saveImportSourceValidationRepo,
  lockImportOwnerStateRepo,
} from './repo.ts'

const IMPORT_PROCESS_TASK = 'system.import.process'
const IMPORT_RECONCILE_TASK = 'system.import.reconcile'

export const IMPORT_PROCESS_TASK_DESC = defineTaskDescriptor(
  IMPORT_PROCESS_TASK,
  z.object({ importJobId: z.string().min(1), outboxEventId: z.uuid().optional() }),
)
export const IMPORT_RECONCILE_TASK_DESC = defineTaskDescriptor(
  IMPORT_RECONCILE_TASK,
  // 巡检任务不读取额外入参，用 JSON 记录 Schema 承载任意附加载荷
  z.record(z.string(), z.json()),
)

const CSV_MIME_TYPE = 'text/csv'
const XLSX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

const DEFAULT_PENDING_STALE_MS = 60_000
const DEFAULT_RUNNING_STUCK_MS = 10 * 60_000
const DEFAULT_RECONCILE_BATCH_LIMIT = 50

function assertImportOwnerAccess(
  actor: AuthenticatedUser,
  ownerId: string,
): Effect.Effect<void, AppError> {
  if (actor.isSuperAdmin || actor.id === ownerId) {
    return Effect.void
  }
  return appError('DATA_SCOPE_DENIED', { resource: '导入任务' })
}

/** 校验导入源文件扩展名与 MIME 类型是否受支持且相互匹配 */
function assertImportFileType(filename: string, mimeType: string): Effect.Effect<void, AppError> {
  return match(evaluateImportFileType(filename, mimeType))
    .with({ ok: true }, () => Effect.void)
    .with({ ok: false }, ({ reason }) => appError('UNPROCESSABLE_ENTITY', { reason }))
    .exhaustive()
}

function rejectImportSourceTicket(status: 'not_owned_or_missing' | 'already_consumed' | 'expired') {
  return match(status)
    .with('not_owned_or_missing', () => appError('DATA_SCOPE_DENIED', { resource: '导入源文件' }))
    .with('already_consumed', () => appError('CONFLICT', { resource: '导入源文件' }))
    .with('expired', () =>
      appError('UNPROCESSABLE_ENTITY', { reason: '导入上传凭证已过期，请重新上传' }),
    )
    .exhaustive()
}

const requireAvailableImportSourceTicket = Effect.fnUntraced(function* (
  lookup: Parameters<typeof inspectImportSourceTicketRepo>[0],
) {
  const result = yield* inspectImportSourceTicketRepo(lookup)
  return yield* match(result)
    .with({ status: 'available' }, ({ ticket }) => Effect.succeed(ticket))
    .with(
      { status: 'not_owned_or_missing' },
      { status: 'already_consumed' },
      { status: 'expired' },
      ({ status }) => rejectImportSourceTicket(status),
    )
    .exhaustive()
})

/** xlsx 为 ZIP 容器，文件头必须为 `PK\x03\x04` */
function hasZipMagic(buffer: Uint8Array): boolean {
  return (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    buffer[2] === 0x03 &&
    buffer[3] === 0x04
  )
}

/**
 * 判断字节内容是否为可接受的 UTF-8 文本：
 * - 用 `TextDecoder` 严格模式拒绝非法 UTF-8 序列（兼容并自动剥离 UTF-8 BOM）；
 * - 拒绝 NUL 与除 `\t` / `\n` / `\r` 外的 C0 控制字节，避免把伪装成文本的二进制内容当作 CSV。
 */
function isUtf8TextContent(buffer: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    return false
  }
  for (const byte of buffer) {
    if (byte === 0x00) {
      return false
    }
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) {
      return false
    }
  }
  return true
}

/**
 * 以真实文件字节校验内容与扩展名一致，杜绝伪造后缀或 `Content-Type`：
 * - `.xlsx` 必须为合法 ZIP 容器（`PK\x03\x04`）；
 * - `.csv` 必须为合法 UTF-8 文本且不含 NUL 等二进制控制字节（允许 UTF-8 BOM）。
 * 预签名 PUT 的 `Content-Type` 未被纳入签名头，不能作为安全控制边界。
 */
function assertImportContentMatchesFilename(
  filename: string,
  buffer: Uint8Array,
): Effect.Effect<void, AppError> {
  const lowerFilename = filename.toLowerCase()
  if (lowerFilename.endsWith('.xlsx')) {
    if (!hasZipMagic(buffer)) {
      return appError('UNPROCESSABLE_ENTITY', {
        reason: '导入文件内容与扩展名不符：.xlsx 必须为合法的 ZIP 容器',
      })
    }
    return Effect.void
  }
  if (lowerFilename.endsWith('.csv')) {
    if (!isUtf8TextContent(buffer)) {
      return appError('UNPROCESSABLE_ENTITY', {
        reason: '导入文件内容与扩展名不符：.csv 必须为合法的 UTF-8 文本',
      })
    }
    return Effect.void
  }
  return appError('UNPROCESSABLE_ENTITY', { reason: '仅支持 .xlsx 或 .csv 格式的表格文件' })
}

export const listImportJobs = Effect.fn('imports.list')(function* (input: ListImportJobsInput) {
  const actor = yield* CurrentActor
  const { rows, total } = yield* listImportJobsRepo(input, {
    actorId: actor.id,
    isSuperAdmin: actor.isSuperAdmin,
  })
  return buildOffsetPage({
    items: rows.map(toImportJob),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

export const getImportJobById = Effect.fn('imports.getById')(function* (id: string) {
  const actor = yield* CurrentActor
  const row = yield* findImportJobByIdRepo(id)
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '导入任务' })
  }
  yield* assertImportOwnerAccess(actor, row.ownerId)
  return toImportJob(row)
})

export const downloadImportTemplate = Effect.fn('imports.downloadTemplate')(function* (
  input: DownloadImportTemplateInput,
) {
  yield* authorizeAction(IMPORT_JOB_WRITE_PERMISSION[input.jobType])
  const { buffer, mimeType, extension } = yield* match(input.format)
    .with('csv', () =>
      Effect.succeed({
        buffer: buildUtf8BomCsv(USER_IMPORT_HEADERS, []),
        mimeType: CSV_MIME_TYPE,
        extension: 'csv' as const,
      }),
    )
    .with('xlsx', () =>
      Effect.tryPromise({
        try: () =>
          buildStyledXlsx({
            sheetName: input.jobType,
            headers: USER_IMPORT_HEADERS,
            rows: [],
            additionalSheets: [
              {
                sheetName: '填写说明',
                headers: ['字段', '规则', '示例'],
                rows: [
                  ['用户名', '必填，系统内唯一', 'example_user'],
                  ['姓名', '必填', '示例用户'],
                  ['邮箱', '选填，填写时须唯一', 'user@example.com'],
                  ['初始密码', '必填，8 至 128 个字符，首次登录需修改', 'ExamplePass!2026'],
                  [
                    '部门编码',
                    scopeStrategy ? '必填，填写启用部门的编码' : '当前未启用部门，请留空',
                    scopeStrategy ? 'RD' : '',
                  ],
                  ['角色编码', '选填，填写启用角色的编码，多个用英文逗号分隔', 'member'],
                  ['状态', '必填，active 启用，disabled 停用', 'active'],
                  ['文件限制', '只读取第一张工作表。单次最多 2000 行、20 MiB。', ''],
                ],
              },
            ],
          }),
        catch: (cause) =>
          appError('INTERNAL_SERVER_ERROR', undefined, {
            cause,
            why: '生成导入模板文件失败',
          }),
      }).pipe(
        Effect.map((xlsxBuffer) => ({
          buffer: xlsxBuffer,
          mimeType: XLSX_MIME_TYPE,
          extension: 'xlsx' as const,
        })),
      ),
    )
    .exhaustive()

  return {
    filename: `${input.jobType}-import-template.${extension}`,
    mimeType,
    contentBase64: Buffer.from(buffer).toString('base64'),
  }
})

export const presignImportUpload = Effect.fn('imports.presignUpload')(function* (
  input: PresignImportUploadInput,
) {
  yield* assertImportFileType(input.filename, input.mimeType)
  if (input.sizeBytes > IMPORT_MAX_FILE_BYTES) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '导入文件大小超出 20 MiB 上限' })
  }
  const actor = yield* authorizeAction(IMPORT_JOB_WRITE_PERMISSION[input.jobType])

  const storage = yield* StorageService
  const signed = yield* storage.presignUpload({
    prefix: 'imports/sources',
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
  })
  yield* createImportSourceTicketRepo({
    objectKey: signed.objectKey,
    originalName: input.filename,
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
    ownerId: actor.id,
    departmentId: actor.departmentId,
  })
  return {
    objectKey: signed.objectKey,
    uploadUrl: signed.uploadUrl,
    method: signed.method,
    headers: { ...signed.headers },
    expiresAt: signed.expiresAt,
  }
})

const ImportSourceValidationSchema = z.object({
  id: z.uuid(),
  etag: z.string().nullable(),
  versionId: z.string().nullable(),
  sha256: z.hash('sha256'),
  accepted: z
    .array(
      z
        .int()
        .min(0)
        .max(IMPORT_MAX_ROWS - 1),
    )
    .max(IMPORT_MAX_ROWS),
  rejected: z
    .array(
      UserImportIssueSchema.omit({ rowNumber: true }).extend({
        index: z
          .int()
          .min(0)
          .max(IMPORT_MAX_ROWS - 1),
      }),
    )
    .max(IMPORT_MAX_ROWS),
})

const inspectImportSource = Effect.fnUntraced(function* (
  input: ValidateImportSourceInput,
  actor: AuthenticatedUser,
) {
  const now = yield* currentInstant
  const lookup = {
    objectKey: input.sourceObjectKey,
    ownerId: actor.id,
    notBefore: now.subtract({ minutes: IMPORT_SOURCE_TICKET_TTL_MINUTES }),
  }
  // 凭证归属与状态先于对象存储访问。
  const ticket = yield* requireAvailableImportSourceTicket(lookup)
  if (input.originalFilename !== ticket.originalName) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '导入文件名与上传凭证不一致' })
  }
  const storage = yield* StorageService
  const head = yield* storage.headObject(input.sourceObjectKey)
  if (!head) {
    yield* requireAvailableImportSourceTicket(lookup)
    return yield* appError('NOT_FOUND', { resource: '导入源文件' })
  }
  if (
    head.contentType?.trim().toLowerCase() !== ticket.mimeType.trim().toLowerCase() ||
    head.contentLength !== ticket.sizeBytes
  ) {
    return yield* appError('UNPROCESSABLE_ENTITY', {
      reason: '导入源文件类型或大小与上传凭证不一致',
    })
  }
  const etag = head.etag ? normalizeObjectEtag(head.etag) : null
  const versionId = head.versionId ?? null
  if (!etag && !versionId) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '无法绑定导入源文件的对象版本' })
  }
  return { lookup, ticket, etag, versionId }
})

const parseImportSource = Effect.fnUntraced(function* (filename: string, buffer: Uint8Array) {
  yield* assertImportContentMatchesFilename(filename, buffer)
  const sheet = yield* Effect.tryPromise({
    try: () =>
      parseSpreadsheetBuffer({
        buffer,
        filename,
        maxBytes: IMPORT_MAX_FILE_BYTES,
        maxRows: IMPORT_MAX_ROWS,
        maxColumns: 32,
        includeRowNumbers: true,
      }),
    catch: (cause) =>
      cause instanceof AppError
        ? cause
        : appError(
            'UNPROCESSABLE_ENTITY',
            { reason: '导入源文件解析失败，请确认文件格式与模板一致' },
            { cause },
          ),
  })
  const header = validateUserImportHeaders(sheet.headers)
  if (!header.ok) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: header.reason })
  }
  if (sheet.rows.some((row) => row.slice(USER_IMPORT_HEADERS.length).some((cell) => cell.trim()))) {
    return yield* appError('UNPROCESSABLE_ENTITY', {
      reason: '表头范围外存在数据，请按模板修正文件',
    })
  }
  return sheet
})

type ImportRole = Effect.Success<ReturnType<typeof loadActiveImportRolesRepo>>[number]
type RowIssue = Pick<UserImportIssue, 'field' | 'reason'>

function checkImportAssignments(
  data: ParsedUserImportRow,
  department: { id: string } | undefined | null,
  roles: ReadonlyMap<string, ImportRole>,
  canView: ReturnType<typeof createRowAccessCheck>,
  grantActor: ReturnType<typeof prepareGrantActor>,
): RowIssue | { departmentId: string | null; roleIds: string[] } {
  if (!scopeStrategy && data.departmentCode) {
    return { field: 'departmentCode', reason: '当前未启用部门，请留空' }
  }
  if (scopeStrategy && !department) {
    return { field: 'departmentCode', reason: '部门编码不存在或已停用' }
  }
  const departmentId = department?.id ?? null
  if (!canView({ departmentId })) {
    return { field: 'departmentCode', reason: '无权在该数据范围内导入用户' }
  }
  const roleIds = []
  for (const code of data.roleCodes) {
    const role = roles.get(code)
    if (!role) {
      return { field: 'roleCodes', reason: '角色编码不存在或已停用' }
    }
    const decision = evaluateGrantAuthority(grantActor, {
      dataScope: role.dataScope,
      permissions: role.permissions,
      customDepartmentIds: role.customDepartmentIds,
      targetDepartmentId: departmentId,
    })
    if (!decision.allowed) {
      return { field: 'roleCodes', reason: decision.reason }
    }
    roleIds.push(role.id)
  }
  return { departmentId, roleIds }
}

const invalidValidation = () =>
  appError('UNPROCESSABLE_ENTITY', {
    reason: '文件或校验结果已变更，请重新上传并校验',
  })

export const validateImportSource = Effect.fn('imports.validateSource')(function* (
  input: ValidateImportSourceInput,
) {
  const actor = yield* authorizeAction(IMPORT_JOB_WRITE_PERMISSION[input.jobType])
  const { lookup, ticket, etag, versionId } = yield* inspectImportSource(input, actor)
  const storage = yield* StorageService
  const buffer = yield* storage.getObject(input.sourceObjectKey, {
    maxBytes: IMPORT_MAX_FILE_BYTES,
    expectedEtag: etag ?? undefined,
    expectedVersionId: versionId ?? undefined,
  })
  if (!buffer || buffer.byteLength !== ticket.sizeBytes) {
    return yield* invalidValidation()
  }
  const sheet = yield* parseImportSource(input.originalFilename, buffer)
  const candidates = sheet.rows.flatMap((rawRow, index) =>
    rawRow.every((cell) => cell.trim() === '')
      ? []
      : [
          {
            index,
            result: validateUserImportRow(
              rawRow,
              sheet.rowNumbers?.[index] ?? index + 2,
              Boolean(scopeStrategy),
            ),
          },
        ],
  )
  const parsed = candidates.flatMap(({ result }) => (result.ok ? [result.data] : []))
  const departments = yield* findActiveImportDepartmentsRepo([
    ...new Set(parsed.map((data) => data.departmentCode)),
  ])
  const departmentsByCode = new Map(departments.map((department) => [department.code, department]))
  const roles = yield* loadActiveImportRolesRepo(parsed.flatMap((data) => data.roleCodes))
  const rolesByCode = new Map(roles.map((role) => [role.code, role]))
  const existing = yield* findExistingImportUsersRepo(
    [...new Set(parsed.map((data) => data.username))],
    [...new Set(parsed.flatMap((data) => (data.email ? [data.email] : [])))],
  )
  const usernames = new Set(existing.map((user) => user.username))
  const emails = new Set(existing.map((user) => user.email))
  const canView = createRowAccessCheck(actor)
  const grantActor = prepareGrantActor(actor)
  const accepted: number[] = []
  const rejected: (RowIssue & { index: number })[] = []

  for (const { index, result } of candidates) {
    if (!result.ok) {
      rejected.push({ index, field: result.field, reason: result.reason })
      continue
    }
    const { data } = result
    const assignment = checkImportAssignments(
      data,
      departmentsByCode.get(data.departmentCode),
      rolesByCode,
      canView,
      grantActor,
    )
    if ('field' in assignment) {
      rejected.push({ index, ...assignment })
    } else if (usernames.has(data.username)) {
      rejected.push({ index, field: 'username', reason: '用户名已存在或在文件中重复' })
    } else if (data.email && emails.has(data.email)) {
      rejected.push({ index, field: 'email', reason: '邮箱已存在或在文件中重复' })
    } else {
      accepted.push(index)
      usernames.add(data.username)
      if (data.email) {
        emails.add(data.email)
      }
    }
  }

  const id = randomUUID()
  const now = yield* currentInstant
  const saved = yield* saveImportSourceValidationRepo(
    { ...lookup, notBefore: now.subtract({ minutes: IMPORT_SOURCE_TICKET_TTL_MINUTES }) },
    {
      id,
      etag,
      versionId,
      sha256: createHash('sha256').update(buffer).digest('hex'),
      accepted,
      rejected,
    },
  )
  if (!saved) {
    yield* requireAvailableImportSourceTicket({
      ...lookup,
      notBefore: now.subtract({ minutes: IMPORT_SOURCE_TICKET_TTL_MINUTES }),
    })
    return yield* invalidValidation()
  }
  return {
    validationId: id,
    totalRows: candidates.length,
    validatedRows: accepted.length,
    issues: rejected.map(({ index, ...issue }) => ({
      ...issue,
      rowNumber: sheet.rowNumbers?.[index] ?? index + 2,
    })),
  }
})

export const createImportJob = Effect.fn('imports.create')(function* (input: CreateImportJobInput) {
  const actor = yield* authorizeAction(IMPORT_JOB_WRITE_PERMISSION[input.jobType])
  const { lookup, ticket, etag, versionId } = yield* inspectImportSource(input, actor)
  const preview = ImportSourceValidationSchema.safeParse(ticket.extra)
  if (
    !preview.success ||
    preview.data.id !== input.validationId ||
    preview.data.etag !== etag ||
    preview.data.versionId !== versionId ||
    preview.data.accepted.length === 0 ||
    preview.data.accepted.length !== input.confirmedRows
  ) {
    return yield* invalidValidation()
  }
  const { accepted, rejected, sha256 } = preview.data
  const db = yield* DbService
  const hatchet = yield* HatchetService
  const audit = yield* AuditService

  // 凭证认领、任务、审计与投递意图同事务提交。
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const claimTime = yield* currentInstant
      const claim = yield* claimImportSourceTicketAtomicRepo({
        ...lookup,
        etag,
        versionId,
        validationId: input.validationId,
        notBefore: claimTime.subtract({ minutes: IMPORT_SOURCE_TICKET_TTL_MINUTES }),
      })
      yield* match(claim.status)
        .with('claimed', () => Effect.void)
        .with('validation_changed', invalidValidation)
        .with('not_owned_or_missing', 'already_consumed', 'expired', rejectImportSourceTicket)
        .exhaustive()

      const created = yield* createImportJobRepo({
        ownerId: actor.id,
        departmentId: actor.departmentId,
        jobType: input.jobType,
        originalFilename: input.originalFilename,
        sourceObjectKey: input.sourceObjectKey,
        sourceResourceId: ticket.id,
        sourceEtag: etag,
        sourceVersionId: versionId,
        validation: { accepted, rejected, sha256 },
      })

      const dto = toImportJob(created)
      yield* audit.record('import_job', {
        action: 'import:create',
        resourceId: dto.id,
        afterSnapshot: dto,
      })
      yield* recordWorkflowIntents(db, hatchet, IMPORT_PROCESS_TASK_DESC, [
        { subjectId: dto.id, dedupeKey: dto.id, input: { importJobId: dto.id } },
      ])
      return dto
    }),
  )
})

const runImportJobWithCleanup = Effect.fnUntraced(function* (
  importJobId: string,
  restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
) {
  const claimed = yield* claimImportJobAtomicRepo(importJobId)
  if (!claimed) {
    return {
      outcome: 'skipped' as const,
      totalRows: 0,
      successRows: 0,
      failedRows: 0,
      errorResourceId: null,
    }
  }

  const db = yield* DbService
  const storage = yield* StorageService
  const sseHub = yield* SseHubService
  const authz = yield* AuthzService
  const maybeInbox = yield* Effect.serviceOption(InboxService)

  let pendingReportKey: string | undefined
  const runResult = yield* Effect.exit(
    Effect.gen(function* () {
      const principal = yield* loadPrincipalFromDb(claimed.ownerId)
      if (!principal) {
        return yield* appError('UNAUTHORIZED', undefined, {
          why: '导入任务发起人不存在，终止导入',
        })
      }
      if (principal.isDisabled) {
        return yield* appError('ACCOUNT_DISABLED', undefined, {
          why: '导入任务发起人已被停用，终止导入',
        })
      }

      if (principal.mustChangePassword) {
        return yield* appError('PASSWORD_CHANGE_REQUIRED')
      }

      const cedarPrincipal = toAuthzPrincipalSlice(principal)
      yield* authz.authorize({
        principal: cedarPrincipal,
        action: 'import:create',
        resource: GLOBAL_RESOURCE,
      })
      yield* authz.authorize({
        principal: cedarPrincipal,
        action: IMPORT_JOB_WRITE_PERMISSION[claimed.jobType],
        resource: GLOBAL_RESOURCE,
      })

      // 入库时已约束 ETag 或版本，读取时绑定认领凭证确认的对象身份。
      const sourceBuffer = yield* storage.getObject(claimed.sourceObjectKey, {
        maxBytes: IMPORT_MAX_FILE_BYTES,
        expectedEtag: claimed.sourceEtag ?? undefined,
        expectedVersionId: claimed.sourceVersionId ?? undefined,
      })
      if (!sourceBuffer) {
        return yield* appError('NOT_FOUND', { resource: '导入源文件' })
      }
      if (
        claimed.validation &&
        createHash('sha256').update(sourceBuffer).digest('hex') !== claimed.validation.sha256
      ) {
        return yield* invalidValidation()
      }
      const sheet = yield* parseImportSource(claimed.originalFilename, sourceBuffer)
      const accepted = claimed.validation ? new Set(claimed.validation.accepted) : null
      const rejected = new Map(claimed.validation?.rejected.map((issue) => [issue.index, issue]))
      let successRows = 0
      const failedRows: Array<
        Omit<ImportFailedRow, 'field'> & { field: ImportFailedRow['field'] | null }
      > = []

      for (const [index, rawRow] of sheet.rows.entries()) {
        const rowNumber = sheet.rowNumbers?.[index] ?? index + 2
        const rejectedRow = rejected.get(index)
        if (rejectedRow) {
          failedRows.push({
            ok: false,
            rowNumber,
            rawRow,
            field: rejectedRow.field,
            reason: rejectedRow.reason,
          })
          continue
        }
        if (accepted ? !accepted.has(index) : rawRow.every((cell) => cell.trim() === '')) {
          continue
        }
        const validated = validateUserImportRow(rawRow, rowNumber, Boolean(scopeStrategy))
        if (!validated.ok) {
          failedRows.push(validated)
          continue
        }

        const data = validated.data
        const provisioning = yield* prepareUserProvisioning(data)
        const rowExit = yield* Effect.exit(
          db.withTransaction(
            Effect.gen(function* () {
              const owner = yield* lockImportOwnerStateRepo(claimed.ownerId)
              if (!owner) {
                return yield* appError('UNAUTHORIZED')
              }
              if (owner.status !== 'active') {
                return yield* appError('ACCOUNT_DISABLED')
              }
              if (owner.mustChangePassword) {
                return yield* appError('PASSWORD_CHANGE_REQUIRED')
              }

              // 逐行事务内重查最新角色、功能权限与数据范围，确保运行中被撤权后立即终止后续行写入
              const rowPrincipal = yield* loadPrincipalFromDb(claimed.ownerId)
              if (!rowPrincipal) {
                return yield* appError('UNAUTHORIZED')
              }
              if (rowPrincipal.isDisabled) {
                return yield* appError('ACCOUNT_DISABLED')
              }
              if (rowPrincipal.mustChangePassword) {
                return yield* appError('PASSWORD_CHANGE_REQUIRED')
              }
              const rowCedarPrincipal = toAuthzPrincipalSlice(rowPrincipal)
              yield* authz.authorize({
                principal: rowCedarPrincipal,
                action: 'import:create',
                resource: GLOBAL_RESOURCE,
              })
              yield* authz.authorize({
                principal: rowCedarPrincipal,
                action: IMPORT_JOB_WRITE_PERMISSION[claimed.jobType],
                resource: GLOBAL_RESOURCE,
              })
              const department = yield* lockActiveImportDepartmentRepo(data.departmentCode)
              const roles = yield* loadActiveImportRolesRepo(data.roleCodes, true)
              const assignment = checkImportAssignments(
                data,
                department,
                new Map(roles.map((role) => [role.code, role])),
                createRowAccessCheck(rowPrincipal),
                prepareGrantActor(rowPrincipal),
              )
              if ('field' in assignment) {
                return assignment
              }
              yield* incrementImportSuccessRepo(claimed.id)
              yield* insertImportedUserRepo({
                provisioning,
                name: data.name,
                ...assignment,
                status: data.status,
              })
              return null
            }),
          ),
        )
        if (Exit.isFailure(rowExit)) {
          // 中断 / Defect / 数据库基础设施故障必须整体中止，绝不能被吞成“单行失败”继续跑
          if (Cause.hasInterrupts(rowExit.cause) || Cause.hasDies(rowExit.cause)) {
            return yield* Effect.failCause(rowExit.cause)
          }
          const failure = Cause.squash(rowExit.cause)
          if (
            isAppErrorLike(failure) &&
            (failure.code === 'UNIQUE_VIOLATION' || failure.code === 'DEPENDENCY_IN_USE')
          ) {
            const field = importConflictField(failure)
            failedRows.push({ ok: false, rowNumber, rawRow, field, reason: failure.message })
            continue
          }
          return yield* Effect.failCause(rowExit.cause)
        }
        if (rowExit.value !== null) {
          failedRows.push({ ok: false, rowNumber, rawRow, ...rowExit.value })
          continue
        }
        successRows += 1
      }

      const totalRows = successRows + failedRows.length
      const status = resolveImportFinalStatus(totalRows, successRows, failedRows.length)

      let errorReport:
        | {
            readonly objectKey: string
            readonly filename: string
            readonly mimeType: string
            readonly sizeBytes: number
            readonly checksumSha256: string
            readonly etag: string | null
            readonly versionId: string | null
          }
        | undefined
      if (failedRows.length > 0) {
        // 错误报告生成/上传与任务进度回写解耦：即便报告失败，已提交行的统计仍会被准确落库，
        // 但 Fiber 中断或 Defect 仍须向上冒泡，避免掩盖真实故障
        const reportExit = yield* Effect.exit(
          Effect.gen(function* () {
            const dataset = buildImportErrorReportDataset(failedRows)
            const reportBuffer = yield* Effect.tryPromise({
              try: () =>
                buildStyledXlsx(
                  claimed.validation
                    ? {
                        sheetName: '失败行',
                        headers: USER_IMPORT_HEADERS,
                        rows: dataset.rows.map((row) => row.slice(0, USER_IMPORT_HEADERS.length)),
                        preserveText: true,
                        additionalSheets: [
                          {
                            sheetName: '错误说明',
                            headers: ['原始行号', '字段', '错误原因'],
                            rows: failedRows.map((failed) => [
                              String(failed.rowNumber),
                              failed.field === null
                                ? '整行'
                                : USER_IMPORT_HEADERS[USER_IMPORT_FIELDS.indexOf(failed.field)],
                              failed.reason,
                            ]),
                          },
                        ],
                      }
                    : {
                        sheetName: '导入错误报告',
                        ...dataset,
                      },
                ),
              catch: (cause) =>
                appError('INTERNAL_SERVER_ERROR', undefined, {
                  cause,
                  why: '生成导入错误报告失败',
                }),
            })
            const checksumSha256 = createHash('sha256').update(reportBuffer).digest('hex')
            const objectKey = yield* createStorageObjectKey('imports/reports')
            pendingReportKey = objectKey
            const stored = yield* storage.putObject({
              objectKey,
              mimeType: XLSX_MIME_TYPE,
              body: reportBuffer,
            })
            return {
              objectKey,
              filename: `${claimed.jobType}-import-errors-${claimed.id.slice(0, 8)}.xlsx`,
              mimeType: XLSX_MIME_TYPE,
              sizeBytes: reportBuffer.byteLength,
              checksumSha256,
              etag: stored.etag,
              versionId: stored.versionId ?? null,
            }
          }),
        )
        if (Exit.isSuccess(reportExit)) {
          errorReport = reportExit.value
        } else if (Cause.hasInterrupts(reportExit.cause) || Cause.hasDies(reportExit.cause)) {
          return yield* Effect.failCause(reportExit.cause)
        } else {
          yield* Effect.logWarning('导入错误报告生成失败', {
            jobId: claimed.id,
            cause: Cause.pretty(reportExit.cause),
          })
          if (pendingReportKey !== undefined) {
            yield* compensateUnregisteredObject(pendingReportKey)
            pendingReportKey = undefined
          }
        }
      }

      const completed = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const done = yield* db.withTransaction(
            Effect.gen(function* () {
              const done = yield* completeImportJobRepo({
                jobId: claimed.id,
                ownerId: claimed.ownerId,
                departmentId: claimed.departmentId,
                status,
                totalRows,
                successRows,
                failedRows: failedRows.length,
                ...(failedRows.length > 0 && !errorReport
                  ? { errorMessage: '失败行文件生成失败，请联系管理员' }
                  : {}),
                ...(errorReport !== undefined ? { errorReport } : {}),
              })
              if (Option.isSome(maybeInbox)) {
                const title = match(status)
                  .with('succeeded', () => '异步导入已完成')
                  .with('partial_failed', () => '异步导入部分失败')
                  .with('failed', () => '异步导入失败')
                  .exhaustive()
                const content = match(status)
                  .with(
                    'succeeded',
                    () =>
                      `文件 ${claimed.originalFilename} 导入完成，共处理 ${totalRows} 行，全部成功。`,
                  )
                  .with(
                    'partial_failed',
                    () =>
                      `文件 ${claimed.originalFilename} 导入完成：成功 ${successRows} 行、失败 ${failedRows.length} 行，请前往任务中心下载错误报告。`,
                  )
                  .with(
                    'failed',
                    () =>
                      `文件 ${claimed.originalFilename} 导入失败（共 ${totalRows} 行），请前往任务中心查看错误报告。`,
                  )
                  .exhaustive()
                yield* maybeInbox.value.deliver({
                  recipientId: claimed.ownerId,
                  category: 'import',
                  title,
                  content,
                  actionUrl: '/system/imports',
                  meta: {
                    jobId: claimed.id,
                    jobType: claimed.jobType,
                    status,
                    totalRows,
                    successRows,
                    failedRows: failedRows.length,
                    errorResourceId: done.errorResourceId,
                  },
                })
              }
              return done
            }),
          )
          pendingReportKey = undefined
          return done
        }),
      )

      if (completed.queuedSourceKey !== undefined) {
        yield* Effect.uninterruptible(deleteQueuedObjectImmediately(completed.queuedSourceKey))
      }

      const event = match(status)
        .with('succeeded', () => 'import.completed' as const)
        .with('partial_failed', () => 'import.completed' as const)
        .with('failed', () => 'import.failed' as const)
        .exhaustive()

      yield* sseHub.publish(claimed.ownerId, {
        event,
        data: {
          jobId: claimed.id,
          jobType: claimed.jobType,
          status,
          totalRows,
          successRows,
          failedRows: failedRows.length,
          errorResourceId: completed.errorResourceId,
        },
      })

      return {
        outcome: status,
        totalRows,
        successRows,
        failedRows: failedRows.length,
        errorResourceId: completed.errorResourceId,
      }
    }).pipe(restore),
  )

  if (Exit.isSuccess(runResult)) {
    return runResult.value
  }

  // 脱敏失败摘要：仅预期 AppError 落库业务提示语，内部堆栈/连接信息绝不透传给前端
  const failure = Cause.squash(runResult.cause)
  const safeErrorMessage = isAppErrorLike(failure)
    ? failure.message
    : '导入任务执行失败，请稍后重试或联系管理员'
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      if (pendingReportKey !== undefined) {
        yield* compensateUnregisteredObject(pendingReportKey)
      }
      const transitioned = yield* failImportJobRepo(claimed.id, safeErrorMessage).pipe(
        Effect.catch((error) =>
          Effect.logWarning('导入失败状态回写失败，交给任务巡检', { code: error.code }).pipe(
            Effect.as(null),
          ),
        ),
      )
      // 仅当真正从 running 跃迁为 failed 时才补发失败通知；已终态（0 行命中）说明
      // 事务内已发出成功通知，此时不得再发失败站内信/SSE 造成前后矛盾
      if (!transitioned) {
        return
      }
      if (transitioned.queuedSourceKey !== undefined) {
        yield* deleteQueuedObjectImmediately(transitioned.queuedSourceKey)
      }
      if (Option.isSome(maybeInbox)) {
        yield* maybeInbox.value
          .deliver({
            recipientId: claimed.ownerId,
            category: 'import',
            title: '异步导入失败',
            content: `文件 ${claimed.originalFilename} 导入任务执行失败：${safeErrorMessage}`,
            actionUrl: '/system/imports',
            meta: {
              jobId: claimed.id,
              jobType: claimed.jobType,
              status: 'failed',
            },
          })
          .pipe(Effect.ignore)
      }
      yield* sseHub
        .publish(claimed.ownerId, {
          event: 'import.failed',
          data: { jobId: claimed.id, jobType: claimed.jobType },
        })
        .pipe(Effect.ignore)
    }),
  )

  return yield* Effect.failCause(runResult.cause)
})

/**
 * Hatchet Worker 执行异步用户导入一条龙：
 * 1. 条件原子抢占 `pending -> running`；
 * 2. 复核触发者当前账号状态、导入/写用户权限，下载并解析 S3 源文件；
 * 3. 逐行用 `validateUserImportRow` 校验，校验部门可见性、角色存在性与防提权，单行事务写入使重复数据仅影响该行；
 * 4. 若存在失败行，生成脱敏错误报告 `.xlsx` 上传私有桶（DB 提交失败时补偿删除）；
 * 5. 回写任务统计与终态，并通过 SSE 推送完成/失败通知。
 */
export const executeImportJob = Effect.fn('imports.executeJob')((importJobId: string) =>
  Effect.uninterruptibleMask((restore) => runImportJobWithCleanup(importJobId, restore)),
)

/**
 * 异步导入任务定时巡检兜底：
 * - 重新派发超过阈值仍处于 `pending` 的任务（已投递但长期未被执行）；
 * - 将长时间卡死在 `running` 的任务原子置为 `failed`，避免永久卡死。
 */
export const reconcileStaleImportJobs = Effect.fn('imports.reconcileStale')(function* (options?: {
  readonly pendingStaleMs?: number
  readonly runningStuckMs?: number
  readonly limit?: number
}) {
  const hatchet = yield* HatchetService
  const nowMs = yield* Clock.currentTimeMillis
  const limit = options?.limit ?? DEFAULT_RECONCILE_BATCH_LIMIT
  const pendingStaleBefore = Temporal.Instant.fromEpochMilliseconds(
    nowMs - (options?.pendingStaleMs ?? DEFAULT_PENDING_STALE_MS),
  )
  const runningStuckBefore = Temporal.Instant.fromEpochMilliseconds(
    nowMs - (options?.runningStuckMs ?? DEFAULT_RUNNING_STUCK_MS),
  )

  const stalePending = yield* findStalePendingImportJobsRepo(pendingStaleBefore, limit, [
    IMPORT_PROCESS_TASK,
  ])
  const db = yield* DbService
  const redispatched = yield* recordWorkflowIntents(
    db,
    hatchet,
    IMPORT_PROCESS_TASK_DESC,
    stalePending.map((job) => ({
      subjectId: job.id,
      dedupeKey: job.id,
      input: { importJobId: job.id },
    })),
  )
  const redispatchedCount = redispatched.length

  const failedStuck = yield* failStuckRunningImportJobsRepo(
    runningStuckBefore,
    '导入任务执行超时，系统已自动标记为失败，请重新发起',
    limit,
  )

  const expiredBefore = Temporal.Instant.fromEpochMilliseconds(nowMs).subtract({
    minutes: IMPORT_SOURCE_TICKET_TTL_MINUTES,
  })
  const tickets = yield* reapExpiredImportSourcesRepo(expiredBefore, limit)
  yield* Effect.forEach(
    [...failedStuck.queuedSourceKeys, ...tickets.map((ticket) => ticket.objectKey)],
    deleteQueuedObjectImmediately,
    { concurrency: 5, discard: true },
  )

  return {
    redispatchedCount,
    failedStuckCount: failedStuck.count,
  }
})

export const presignImportErrorReportDownload = Effect.fn('imports.presignErrorReport')(function* (
  jobId: string,
) {
  const job = yield* findImportJobByIdRepo(jobId)
  return yield* signImportReport(job)
})

export const presignImportResourceDownload = Effect.fnUntraced(function* (resourceId: string) {
  yield* authorizeAction('import:read')
  return yield* signImportReport(yield* findImportJobByReportIdRepo(resourceId))
})

const signImportReport = Effect.fnUntraced(function* (
  job: Effect.Success<ReturnType<typeof findImportJobByIdRepo>>,
) {
  const actor = yield* CurrentActor
  if (!job) {
    return yield* appError('NOT_FOUND', { resource: '导入任务' })
  }
  yield* assertImportOwnerAccess(actor, job.ownerId)

  const resourceId = yield* match(evaluateImportErrorReportDownload(job))
    .with({ kind: 'ready' }, ({ resourceId: id }) => Effect.succeed(id))
    .with({ kind: 'no_error_report' }, () =>
      appError('STATE_TRANSITION_CONFLICT', {
        resource: '导入错误报告',
        from: job.status,
        to: 'partial_failed',
      }),
    )
    .exhaustive()

  const resource = yield* findImportResourceRepo(resourceId)
  if (!resource || resource.purpose !== 'import_error_report') {
    return yield* appError('NOT_FOUND', { resource: '导入错误报告文件' })
  }

  const storage = yield* StorageService
  const signed = yield* storage.presignDownload({
    objectKey: resource.objectKey,
    filename: resource.originalName,
    disposition: 'attachment',
    ...(resource.versionId ? { versionId: resource.versionId } : {}),
  })
  return {
    jobId: job.id,
    resourceId: resource.id,
    filename: resource.originalName,
    downloadUrl: signed.downloadUrl,
    expiresAt: signed.expiresAt,
  }
})
