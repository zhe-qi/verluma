import { createHash } from 'node:crypto'

import { Cause, Clock, Effect, Exit, Option } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { HatchetService, defineTaskDescriptor } from '#infra/hatchet.layer'
import { InboxService } from '#infra/inbox.layer'
import { buildStyledXlsx, parseSpreadsheetBuffer } from '#infra/spreadsheet'
import { StorageService, createStorageObjectKey, normalizeObjectEtag } from '#infra/storage.layer'
import { currentInstant } from '#shared/current-instant'
import { authorizeAction, toAuthzPrincipalSlice, type AuthenticatedUser } from '#shared/data-scope'
import { appError, isAppErrorLike, type AppError } from '#shared/errors'
import { hashPasswordEffect } from '#shared/password'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { createRowAccessCheck, evaluateGrantAuthority, prepareGrantActor } from '#shared/scope-plan'
import { SseHubService } from '#shared/sse-hub'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  IMPORT_MAX_FILE_BYTES,
  buildOffsetPage,
  type CreateImportJobInput,
  type DownloadImportTemplateInput,
  type ListImportJobsInput,
  type PresignImportUploadInput,
} from '@verluma/contract'

import { buildUtf8BomCsv } from '../exports/logic.ts'
import { resolveResourcePurpose } from '../resources/logic.ts'
import { compensateUnregisteredObject } from '../resources/service.ts'
import { deleteQueuedObjectImmediately } from '../resources/tasks.ts'
import {
  IMPORT_JOB_WRITE_PERMISSION,
  IMPORT_SOURCE_TICKET_TTL_MINUTES,
  IMPORT_MAX_ROWS,
  USER_IMPORT_EXAMPLE_ROW,
  USER_IMPORT_HEADERS,
  buildImportErrorReportDataset,
  evaluateImportErrorReportDownload,
  evaluateImportFileType,
  resolveImportFinalStatus,
  toImportJob,
  validateUserImportHeaders,
  validateUserImportRow,
  type ImportFailedRow,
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
  incrementImportSuccessRepo,
  insertImportedUserRepo,
  inspectImportSourceTicketRepo,
  listImportJobsRepo,
  lockActiveImportDepartmentRepo,
  lockActiveRolesByCodesRepo,
  lockImportOwnerStateRepo,
} from './repo.ts'

const IMPORT_PROCESS_TASK = 'system.import.process'
const IMPORT_RECONCILE_TASK = 'system.import.reconcile'

export const IMPORT_PROCESS_TASK_DESC = defineTaskDescriptor(
  IMPORT_PROCESS_TASK,
  z.object({ importJobId: z.string().min(1) }),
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

/** 用户导入模板中部门编码、角色编码所在列索引（与模板表头严格对应） */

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
        buffer: buildUtf8BomCsv(USER_IMPORT_HEADERS, [USER_IMPORT_EXAMPLE_ROW]),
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
            rows: [USER_IMPORT_EXAMPLE_ROW],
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

export const createImportJob = Effect.fn('imports.create')(function* (input: CreateImportJobInput) {
  const actor = yield* authorizeAction(IMPORT_JOB_WRITE_PERMISSION[input.jobType])
  if (!input.sourceObjectKey.startsWith('imports/sources/')) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '导入源文件对象键非法' })
  }

  const now = yield* currentInstant
  const ticketLookup = {
    objectKey: input.sourceObjectKey,
    ownerId: actor.id,
    notBefore: now.subtract({ minutes: IMPORT_SOURCE_TICKET_TTL_MINUTES }),
  }
  // 先确认凭证归属和状态，再访问对象存储，避免通过对象键探测他人的文件。
  const ticket = yield* requireAvailableImportSourceTicket(ticketLookup)
  if (input.originalFilename !== ticket.originalName) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '导入文件名与上传凭证不一致' })
  }

  const storage = yield* StorageService
  const head = yield* storage.headObject(input.sourceObjectKey)
  if (!head) {
    // 并发创建的任务可能已消费凭证并清理源文件，仍应返回消费冲突。
    yield* requireAvailableImportSourceTicket(ticketLookup)
    return yield* appError('NOT_FOUND', { resource: '导入源文件' })
  }

  // 预签名 PUT 的 Content-Type 不在 AWS S3 签名头范围内，不能作为安全边界；
  // 此处仅依据对象元数据做快速预检，真实字节内容会在 Worker 解析前用魔数/编码再次校验。
  if (
    head.contentType?.trim().toLowerCase() !== ticket.mimeType.trim().toLowerCase() ||
    head.contentLength !== ticket.sizeBytes
  ) {
    return yield* appError('UNPROCESSABLE_ENTITY', {
      reason: '导入源文件类型或大小与上传凭证不一致',
    })
  }

  const sourceEtag = head.etag ? normalizeObjectEtag(head.etag) : null
  const sourceVersionId = head.versionId ?? null
  if (!sourceEtag && !sourceVersionId) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '无法绑定导入源文件的对象版本' })
  }

  const reqCtx = yield* CurrentRequestContext
  const db = yield* DbService
  const hatchet = yield* HatchetService
  const audit = yield* AuditService

  // 凭证认领、任务落库与审计同事务提交，Hatchet 派发由提交后钩子执行。
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const claimTime = yield* currentInstant
      const claim = yield* claimImportSourceTicketAtomicRepo({
        ...ticketLookup,
        etag: sourceEtag,
        versionId: sourceVersionId,
        notBefore: claimTime.subtract({ minutes: IMPORT_SOURCE_TICKET_TTL_MINUTES }),
      })
      yield* match(claim.status)
        .with('claimed', () => Effect.void)
        .with('not_owned_or_missing', 'already_consumed', 'expired', rejectImportSourceTicket)
        .exhaustive()

      const created = yield* createImportJobRepo({
        ownerId: actor.id,
        departmentId: actor.departmentId,
        jobType: input.jobType,
        originalFilename: input.originalFilename,
        sourceObjectKey: input.sourceObjectKey,
        sourceResourceId: ticket.id,
        sourceEtag,
        sourceVersionId,
      })

      const dto = toImportJob(created)
      yield* audit.record('import_job', {
        action: 'import:create',
        resourceId: dto.id,
        afterSnapshot: dto,
      })
      yield* db.onAfterCommit(
        hatchet.runNoWait(
          IMPORT_PROCESS_TASK_DESC,
          { importJobId: dto.id },
          reqCtx?.traceId !== undefined ? { traceId: reqCtx.traceId } : undefined,
        ),
      )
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

      if (!claimed.sourceEtag && !claimed.sourceVersionId) {
        return yield* appError('UNPROCESSABLE_ENTITY', {
          reason: '导入任务缺少源文件的对象版本，请重新上传并发起任务',
        })
      }
      const sourceBuffer = yield* storage.getObject(claimed.sourceObjectKey, {
        maxBytes: IMPORT_MAX_FILE_BYTES,
        expectedEtag: claimed.sourceEtag ?? undefined,
        expectedVersionId: claimed.sourceVersionId ?? undefined,
      })
      if (!sourceBuffer) {
        return yield* appError('NOT_FOUND', { resource: '导入源文件' })
      }
      // 预签名上传的 Content-Type 不可信，解析前必须基于真实字节校验魔数/编码与扩展名一致
      yield* assertImportContentMatchesFilename(claimed.originalFilename, sourceBuffer)
      const sheet = yield* Effect.tryPromise({
        try: () =>
          parseSpreadsheetBuffer({
            buffer: sourceBuffer,
            filename: claimed.originalFilename,
            maxBytes: IMPORT_MAX_FILE_BYTES,
            maxRows: IMPORT_MAX_ROWS,
            maxColumns: 32,
          }),
        catch: (cause) =>
          isAppErrorLike(cause)
            ? cause
            : appError(
                'UNPROCESSABLE_ENTITY',
                { reason: '导入源文件解析失败，请确认文件格式与模板一致' },
                { cause },
              ),
      })

      // 表头不一致时立即失败且不生成错误报告，避免列错位时把明文初始密码写入错误文件
      const headerDecision = validateUserImportHeaders(sheet.headers)
      if (!headerDecision.ok) {
        return yield* appError('UNPROCESSABLE_ENTITY', { reason: headerDecision.reason })
      }
      if (sheet.rows.length > IMPORT_MAX_ROWS) {
        return yield* appError('UNPROCESSABLE_ENTITY', {
          reason: `导入数据行数 ${sheet.rows.length} 超过单次上限 ${IMPORT_MAX_ROWS} 行`,
        })
      }

      let successRows = 0
      const failedRows: ImportFailedRow[] = []
      let rowNumber = 1

      for (const rawRow of sheet.rows) {
        rowNumber += 1
        if (rawRow.every((cell) => cell.trim() === '')) {
          continue
        }

        const validated = validateUserImportRow(rawRow, rowNumber)
        if (!validated.ok) {
          failedRows.push(validated)
          continue
        }

        const data = validated.data
        const passwordHash = yield* hashPasswordEffect(data.password)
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
              const rowActorSlice = prepareGrantActor(rowPrincipal)
              const rowCanView = createRowAccessCheck(rowPrincipal)

              const department = yield* lockActiveImportDepartmentRepo(data.departmentCode)
              if (!department) {
                return `部门编码 ${data.departmentCode} 不存在或已停用`
              }
              const departmentId = department.id
              if (!rowCanView({ departmentId })) {
                return `无权将用户导入到部门 ${data.departmentCode}`
              }

              const selectedRoles = yield* lockActiveRolesByCodesRepo(data.roleCodes)
              const activeCodes = new Set(selectedRoles.map((role) => role.code))
              const missingCode = data.roleCodes.find((code) => !activeCodes.has(code))
              if (missingCode !== undefined) {
                return `角色编码 ${missingCode} 不存在或已停用`
              }
              for (const role of selectedRoles) {
                const decision = evaluateGrantAuthority(rowActorSlice, {
                  dataScope: role.dataScope,
                  permissions: role.permissions,
                  customDepartmentIds: role.customDepartmentIds,
                  targetDepartmentId: departmentId,
                })
                if (!decision.allowed) {
                  return decision.reason
                }
              }

              yield* incrementImportSuccessRepo(claimed.id)
              yield* insertImportedUserRepo({
                username: data.username,
                name: data.name,
                email: data.email,
                passwordHash,
                departmentId,
                roleIds: selectedRoles.map((role) => role.id),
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
            failedRows.push({ ok: false, rowNumber, rawRow, reason: failure.message })
            continue
          }
          return yield* Effect.failCause(rowExit.cause)
        }
        if (rowExit.value !== null) {
          failedRows.push({ ok: false, rowNumber, rawRow, reason: rowExit.value })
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
                buildStyledXlsx({
                  sheetName: '导入错误报告',
                  headers: dataset.headers,
                  rows: dataset.rows,
                }),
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
        } else if (pendingReportKey !== undefined) {
          yield* compensateUnregisteredObject(pendingReportKey)
          pendingReportKey = undefined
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
                      `文件 ${claimed.originalFilename} 导入完成：成功 ${successRows} 行、失败 ${failedRows.length} 行，请前往导入中心下载错误报告。`,
                  )
                  .with(
                    'failed',
                    () =>
                      `文件 ${claimed.originalFilename} 导入失败（共 ${totalRows} 行），请前往导入中心查看错误报告。`,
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

      yield* Effect.uninterruptible(deleteQueuedObjectImmediately(claimed.sourceObjectKey))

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
            Effect.as(false),
          ),
        ),
      )
      // 仅当真正从 running 跃迁为 failed 时才补发失败通知；已终态（0 行命中）说明
      // 事务内已发出成功通知，此时不得再发失败站内信/SSE 造成前后矛盾
      if (!transitioned) {
        return
      }
      yield* deleteQueuedObjectImmediately(claimed.sourceObjectKey)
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
 * - 重新派发超过阈值仍处于 `pending` 的任务（弥补 `onAfterCommit` 触发 Hatchet 瞬断丢失）；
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

  const stalePending = yield* findStalePendingImportJobsRepo(pendingStaleBefore, limit)
  const dispatchResults =
    stalePending.length > 0
      ? yield* Effect.forEach(
          stalePending,
          (job) =>
            hatchet.runNoWait(IMPORT_PROCESS_TASK_DESC, { importJobId: job.id }).pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            ),
          { concurrency: 5 },
        )
      : []
  const redispatchedCount = dispatchResults.filter(Boolean).length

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
    [
      ...failedStuck.map((job) => job.sourceObjectKey),
      ...tickets.map((ticket) => ticket.objectKey),
    ],
    deleteQueuedObjectImmediately,
    { concurrency: 5, discard: true },
  )

  return {
    redispatchedCount,
    failedStuckCount: failedStuck.length,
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
  if (!resource || resolveResourcePurpose(resource) !== 'import_error_report') {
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
