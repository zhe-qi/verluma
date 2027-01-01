import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { AuditService } from '#infra/audit.layer'
import { DbService } from '#infra/db.layer'
import { HatchetService } from '#infra/hatchet.layer'
import { strongObjectEtag } from '#infra/storage-object'
import { StorageService } from '#infra/storage.layer'
import { transferFormats } from '#infra/table-capabilities'
import { transferPolicy, verifyTransferPolicy, type TransferPolicy } from '#infra/transfer-policy'
import { spreadsheetTemplate, verifyStoredArtifact } from '#infra/transfer-sheet'
import { currentInstant } from '#shared/current-instant'
import { authorizeAction, type AuthenticatedUser } from '#shared/data-scope/access'
import { appError, type AppError } from '#shared/errors'
import { reauthorizeActor } from '#shared/principal-loader'
import { CurrentActor } from '#shared/request-context'
import { spreadsheetFormats } from '#shared/spreadsheet-formats'
import {
  USER_IMPORT_HEADERS,
  buildOffsetPage,
  type DownloadImportTemplateInput,
  type ExportFileFormat,
  type ListImportJobsInput,
  type PresignImportUploadInput,
  type PreflightImportInput,
  type ConfirmImportInput,
  type ListImportIssuesInput,
} from '@verluma/contract'

import { scopeStrategy } from '../../composition/scope-strategy.gen.ts'
import {
  IMPORT_JOB_WRITE_PERMISSION,
  IMPORT_SOURCE_TICKET_TTL_MINUTES,
  importPolicy,
  IMPORT_PROTOCOL_VERSION,
  evaluateImportFileType,
  toImportJob,
} from './logic.ts'
import { enqueueImport, queuedStage, requireImportFormat } from './ports.ts'
import { authorizeImportOwner, validBinding, invalidValidation } from './provisioning.ts'
import {
  claimImportSourceTicketAtomicRepo,
  createImportJobRepo,
  createImportSourceTicketRepo,
  findImportJobByIdRepo,
  findImportReportRepo,
  inspectImportSourceTicketRepo,
  listImportJobsRepo,
  pageImportIssuesRepo,
  updateImportJobRepo,
  retireImportSourcesRepo,
  endImportAttemptRepo,
} from './repo.ts'

// XLSX 存在两份同时落盘的输入，分别由 API 和 Go 保管，解压额外开销在全工作簿预检时核算。
function uploadLimit(format: ExportFileFormat, policy: TransferPolicy) {
  const copies = spreadsheetFormats[format].inputCopies
  return Math.min(policy.maxInputBytes, Math.floor(policy.maxTempBytes / copies))
}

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

export const listImportFormats = Effect.fn('imports.formats')(function* () {
  yield* authorizeAction(IMPORT_JOB_WRITE_PERMISSION.users)
  return { formats: [...(yield* transferFormats)] }
})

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
  return toImportJob({ ...row, columnOrder: row.snapshot?.columnOrder })
})

export const presignImportUpload = Effect.fn('imports.presignUpload')(function* (
  input: PresignImportUploadInput,
) {
  yield* assertImportFileType(input.filename, input.mimeType)
  const policy = yield* transferPolicy('imports')
  const maxSizeBytes = uploadLimit(yield* requireImportFormat(input.filename), policy)
  if (input.sizeBytes > maxSizeBytes) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '导入文件大小超出部署安全预算' })
  }
  const actor = yield* authorizeAction(IMPORT_JOB_WRITE_PERMISSION[input.jobType])

  const storage = yield* StorageService
  const signed = yield* storage.presignUpload({
    prefix: 'imports/sources',
    maxSizeBytes,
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

const inspectImportSource = Effect.fnUntraced(function* (
  input: PreflightImportInput,
  actor: AuthenticatedUser,
  policy: TransferPolicy,
) {
  const now = yield* currentInstant
  const lookup = {
    objectKey: input.sourceObjectKey,
    ownerId: actor.id,
    notBefore: now.subtract({ minutes: IMPORT_SOURCE_TICKET_TTL_MINUTES }),
  }
  // 凭证归属与状态先于对象存储访问。
  const ticket = yield* requireAvailableImportSourceTicket(lookup)
  yield* assertImportFileType(ticket.originalName, ticket.mimeType)
  if (ticket.sizeBytes > uploadLimit(yield* requireImportFormat(ticket.originalName), policy)) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '文件超出部署安全预算' })
  }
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
  const etag = strongObjectEtag(head.etag)
  const versionId = head.versionId ?? null
  if (!etag && !versionId) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '无法绑定导入源文件的对象版本' })
  }
  return { lookup, ticket, etag, versionId }
})

export const presignImportErrorReportDownload = Effect.fn('imports.presignErrorReport')(function* (
  jobId: string,
) {
  return yield* signImportReport({ jobId })
})

export const presignImportResourceDownload = Effect.fnUntraced(function* (resourceId: string) {
  return yield* signImportReport({ resourceId })
})

const signImportReport = Effect.fnUntraced(function* (
  lookup: Parameters<typeof findImportReportRepo>[0],
) {
  yield* authorizeAction('import:read')
  const actor = yield* CurrentActor
  const report = yield* findImportReportRepo(lookup)
  if (!report) {
    return yield* appError('NOT_FOUND', { resource: '导入任务' })
  }
  const { job, resource } = report
  yield* assertImportOwnerAccess(actor, job.ownerId)
  const principal = yield* reauthorizeActor(actor.id, 'import:read')
  yield* assertImportOwnerAccess(principal, job.ownerId)
  if (!job.errorResourceId) {
    return yield* appError('STATE_TRANSITION_CONFLICT', {
      resource: '导入错误报告',
      from: job.status,
      to: 'partial_failed',
    })
  }
  if (!resource || job.reportStatus !== 'succeeded') {
    return yield* appError('NOT_FOUND', { resource: '导入错误报告文件' })
  }

  const storage = yield* StorageService
  yield* verifyStoredArtifact(resource)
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

export const listImportIssues = Effect.fn('imports.issues')(function* (
  input: ListImportIssuesInput,
) {
  const job = yield* getImportJobById(input.id)
  if (!job.validationId) {
    return buildOffsetPage({ ...input, items: [], total: 0 })
  }
  const { rows, total } = yield* pageImportIssuesRepo(job.validationId, input)
  return buildOffsetPage({
    ...input,
    total,
    items: rows.map((row) => ({
      ordinal: row.ordinal,
      sheet: row.sheet,
      rowNumber: row.line,
      field: row.field,
      code: row.code!,
      reason: row.reason!,
    })),
  })
})

export const buildImportTemplate = Effect.fnUntraced(function* (
  format: DownloadImportTemplateInput['format'],
  policy: TransferPolicy,
) {
  const sheets = [{ name: 'users', headers: USER_IMPORT_HEADERS, rows: [] as string[][] }]
  const instructions = {
    name: '填写说明',
    headers: ['字段', '规则', '示例'],
    rows: [
      ['用户名', '必填，系统内唯一', 'example_user'],
      ['姓名', '必填', '示例用户'],
      ['邮箱', '选填，填写时须唯一', 'user@example.com'],
      ['初始密码', '必填，15 至 128 个字符，首次登录需修改', '请用密码管理器分别生成'],
      [
        '部门编码',
        scopeStrategy ? '必填，填写启用部门的编码' : '当前未启用部门，请留空',
        scopeStrategy ? 'RD' : '',
      ],
      ['角色编码', '选填，填写启用角色的编码，多个用英文逗号分隔', 'member'],
      ['状态', '必填，active 启用，disabled 停用', 'active'],
      [
        '文件限制',
        '只读取第一张工作表，文件最多 ' +
          uploadLimit('xlsx', policy) +
          ' 字节。' +
          (policy.maxRows ? '数据最多 ' + policy.maxRows + ' 行。' : ''),
        '',
      ],
    ],
  }
  return yield* spreadsheetTemplate({
    format,
    policy,
    sheets: format === 'xlsx' ? [...sheets, instructions] : sheets,
  })
})

export const downloadImportTemplate = Effect.fn('imports.downloadTemplate')(function* (
  input: DownloadImportTemplateInput,
) {
  yield* authorizeAction(IMPORT_JOB_WRITE_PERMISSION[input.jobType])
  const bytes = yield* buildImportTemplate(input.format, yield* transferPolicy('imports'))
  return {
    filename: input.jobType + '-import-template.' + input.format,
    mimeType: spreadsheetFormats[input.format].mimeType,
    contentBase64: Buffer.from(bytes).toString('base64'),
  }
})

/** 受理只核验上传归属和对象元数据。锁内认领、任务、审计与发件箱共同提交。 */
export const preflightImport = Effect.fn('imports.preflight')(function* (
  input: PreflightImportInput,
) {
  const actor = yield* authorizeAction(IMPORT_JOB_WRITE_PERMISSION[input.jobType])
  const policy = yield* transferPolicy('imports')
  yield* authorizeAction('import:read')
  const { lookup, ticket, etag, versionId } = yield* inspectImportSource(input, actor, policy)
  const db = yield* DbService
  const audit = yield* AuditService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const now = yield* currentInstant
      const format = yield* requireImportFormat(ticket.originalName)
      const reportFormat = (yield* transferFormats).includes('xlsx') ? 'xlsx' : format
      const claim = yield* claimImportSourceTicketAtomicRepo({
        ...lookup,
        etag,
        versionId,
        resourceId: ticket.id,
        notBefore: now.subtract({ minutes: IMPORT_SOURCE_TICKET_TTL_MINUTES }),
      })
      if (claim.status !== 'claimed') {
        return yield* rejectImportSourceTicket(claim.status)
      }
      const row = yield* createImportJobRepo({
        ...input,
        ownerId: actor.id,
        departmentId: actor.departmentId,
        sourceResourceId: ticket.id,
        sourceEtag: etag,
        sourceVersionId: versionId,
        sourceSize: ticket.sizeBytes,
        protocolVersion: IMPORT_PROTOCOL_VERSION,
        policy: { ...policy, reportFormat },
        createdAt: now,
        updatedAt: now,
        createdBy: actor.id,
        updatedBy: actor.id,
        ...queuedStage('preflight', policy, now),
      })
      const dto = toImportJob(row)
      yield* audit.record('import_job', {
        action: 'import:preflight',
        resourceId: row.id,
        afterSnapshot: dto,
      })
      yield* enqueueImport(row.id, 'preflight')
      return dto
    }),
  )
})

export const confirmImport = Effect.fn('imports.confirm')(function* (input: ConfirmImportInput) {
  const db = yield* DbService
  const actor = yield* CurrentActor
  const audit = yield* AuditService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const job = yield* findImportJobByIdRepo(input.id, true)
      if (!job) {
        return yield* appError('NOT_FOUND', { resource: '导入任务' })
      }
      if (job.ownerId !== actor.id) {
        return yield* appError('DATA_SCOPE_DENIED', { resource: '导入确认' })
      }
      yield* authorizeImportOwner(job, true)
      yield* requireImportFormat(job.originalFilename)
      const policy = yield* verifyTransferPolicy('imports', importPolicy(job.policy)?.budget)
      if (
        job.stage !== 'confirmation' ||
        job.status !== 'pending' ||
        job.confirmedAt ||
        !job.validatedRows ||
        job.validatedRows !== input.confirmedRows ||
        job.validationId !== input.validationId ||
        !validBinding(job)
      ) {
        return yield* invalidValidation()
      }
      const now = yield* currentInstant
      const row = yield* updateImportJobRepo(job, {
        ...queuedStage('commit', policy, now),
        confirmedAt: now,
        updatedBy: actor.id,
      })
      const dto = toImportJob(row)
      yield* audit.record('import_job', {
        action: 'import:confirm',
        resourceId: job.id,
        beforeSnapshot: toImportJob(job),
        afterSnapshot: dto,
      })
      yield* enqueueImport(job.id, 'commit')
      return dto
    }),
  )
})

export const cancelImport = Effect.fn('imports.cancel')(function* (id: string) {
  const actor = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const job = yield* findImportJobByIdRepo(id, true)
      if (!job) {
        return yield* appError('NOT_FOUND', { resource: '导入任务' })
      }
      yield* assertImportOwnerAccess(actor, job.ownerId)
      if (job.stage === 'cancelled') {
        return toImportJob(job)
      }
      if (job.stage === 'done') {
        return yield* appError('STATE_TRANSITION_CONFLICT', {
          resource: '导入任务',
          from: job.status,
          to: 'cancelled',
        })
      }
      const now = yield* currentInstant
      const row = yield* updateImportJobRepo(
        job,
        {
          stage: 'cancelled',
          status: 'failed',
          errorCode: 'CANCELLED',
          errorMessage: '任务已取消，已提交记录保持不变',
          reportStatus: job.stage === 'report' ? 'failed' : 'none',
          completedAt: now,
          deadlineAt: null,
          attemptId: null,
          runId: null,
          updatedBy: actor.id,
        },
        true,
      )
      const release = job.status === 'running' ? job.deadlineAt?.add({ minutes: 1 }) : undefined
      if (job.runId) {
        const hatchet = yield* HatchetService
        yield* db.onAfterCommit(
          hatchet
            .cancelRun(job.runId)
            .pipe(
              Effect.flatMap((cancelled) =>
                cancelled
                  ? Effect.void
                  : Effect.logWarning('导入取消已提交，调度器未确认终止执行', { id }),
              ),
            ),
        )
      }
      yield* endImportAttemptRepo(job, 'CANCELLED', release)
      yield* retireImportSourcesRepo(job, release)
      const dto = toImportJob(row)
      yield* audit.record('import_job', {
        action: 'import:cancel',
        resourceId: id,
        beforeSnapshot: toImportJob(job),
        afterSnapshot: dto,
      })
      return dto
    }),
  )
})
