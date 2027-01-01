import { randomUUID, createHash } from 'node:crypto'
import { open, unlink, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Clock, Effect, Option } from 'effect'
import { z } from 'zod'

import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { EnvService } from '#infra/env'
import { type TransferPolicy } from '#infra/transfer-policy'
import { writeSpreadsheet, readSpreadsheet, type SpreadsheetBatch } from '#infra/transfer-sheet'
import { lockApprovalBusinessActor } from '#shared/approval-bindings'
import { toAuthzPrincipalSlice, type AuthenticatedUser } from '#shared/data-scope/access'
import {
  createRowAccessCheck,
  evaluateGrantAuthority,
  prepareGrantActor,
  requiresDepartment,
} from '#shared/data-scope/plan'
import { appError, type AppError } from '#shared/errors'
import { reauthorizeActor } from '#shared/principal-loader'
import { spreadsheetFormats } from '#shared/spreadsheet-formats'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import { USER_IMPORT_FIELDS, USER_IMPORT_HEADERS, type UserImportIssue } from '@verluma/contract'
import { listedPassword } from '@verluma/db/password-policy'

import { scopeStrategy } from '../../composition/scope-strategy.gen.ts'
import { prepareUserProvisioning } from '../users/provisioning.ts'
import {
  IMPORT_JOB_WRITE_PERMISSION,
  importPolicy,
  invalidReportCell,
  projectFailureRow,
  validateUserImportHeaders,
  validateUserImportRow,
  type ParsedUserImportRow,
} from './logic.ts'
import { requireImportFormat } from './ports.ts'
import {
  appendImportRecordsRepo,
  commitImportRowRepo,
  findActiveImportDepartmentsRepo,
  findExistingImportUsersRepo,
  importConflictField,
  insertImportedUserRepo,
  loadActiveImportRolesRepo,
  lockActiveImportDepartmentRepo,
  lockActiveImportRepo,
  loadPreflightDuplicatesRepo,
  pageImportRecordsRepo,
  updateImportJobRepo,
  type ImportRecord,
  type ImportJobRow,
} from './repo.ts'

type ImportRole = Effect.Success<ReturnType<typeof loadActiveImportRolesRepo>>[number]
type RowIssue = Pick<UserImportIssue, 'field' | 'reason'>

function checkImportAssignments(
  data: ParsedUserImportRow,
  department: { id: string } | undefined | null,
  roles: ReadonlyMap<string, ImportRole>,
  canView: ReturnType<typeof createRowAccessCheck>,
  grantActor: ReturnType<typeof prepareGrantActor>,
):
  | RowIssue
  | { departmentId: string | null; grants: { roleId: string; departmentId: string | null }[] } {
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
  const grants = []
  for (const code of data.roleCodes) {
    const role = roles.get(code)
    if (!role) {
      return { field: 'roleCodes', reason: '角色编码不存在或已停用' }
    }
    const targetDepartmentId = requiresDepartment(role) ? departmentId : null
    const decision = evaluateGrantAuthority(
      grantActor,
      {
        dataScope: role.dataScope,
        permissions: role.permissions,
        scopeOverrides: role.scopeOverrides,
        customDepartmentIds: role.customDepartmentIds,
        targetDepartmentId,
      },
      'user:write',
    )
    if (!decision.allowed) {
      return { field: 'roleCodes', reason: decision.reason }
    }
    grants.push({ roleId: role.id, departmentId: targetDepartmentId })
  }
  return { departmentId, grants }
}

export const invalidValidation = () =>
  appError('UNPROCESSABLE_ENTITY', {
    reason: '文件或校验结果已变更，请重新上传并校验',
  })

export const authorizeImportOwner = Effect.fnUntraced(function* (job: ImportJobRow, lock = false) {
  const principal = lock
    ? yield* lockApprovalBusinessActor(job.ownerId, 'import:create')
    : yield* reauthorizeActor(job.ownerId, 'import:create')
  const authz = yield* AuthzService
  for (const action of ['import:read', IMPORT_JOB_WRITE_PERMISSION[job.jobType]] as const) {
    yield* authz.authorize({
      principal: toAuthzPrincipalSlice(principal),
      action,
      resource: GLOBAL_RESOURCE,
    })
  }
  return principal
})

function hashKey(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

// 摘要绑定完整源身份、私有快照、模板规则和预检版本。行集合另行顺序校验。
function binding(
  job: ImportJobRow,
  snapshot: NonNullable<ImportJobRow['snapshot']>,
  validationId: string,
  total: number,
  accepted: number,
) {
  return hashKey(
    JSON.stringify([
      job.id,
      job.ownerId,
      job.jobType,
      job.protocolVersion,
      job.originalFilename,
      job.sourceResourceId,
      job.sourceObjectKey,
      job.sourceVersionId,
      job.sourceEtag,
      job.sourceSize,
      job.policy,
      Boolean(scopeStrategy),
      USER_IMPORT_HEADERS,
      validationId,
      total,
      accepted,
      snapshot.objectKey,
      snapshot.sizeBytes,
      snapshot.etag,
      snapshot.versionId,
      snapshot.checksumSha256,
      // 标准模板沿用原摘要，非标准列序与预检结果一同绑定。
      ...(snapshot.columnOrder ? [snapshot.columnOrder] : []),
    ]),
  )
}

function locationKey(record: Pick<ImportRecord, 'ordinal' | 'line' | 'sheet' | 'accepted'>) {
  return JSON.stringify([record.ordinal, record.line, record.sheet, record.accepted])
}

export function validBinding(job: ImportJobRow) {
  const { snapshot, validationId, totalRows, validatedRows, confirmationDigest } = job
  return Boolean(
    snapshot &&
    validationId &&
    snapshot.sizeBytes === job.sourceSize &&
    snapshot.checksumSha256 &&
    (snapshot.etag || snapshot.versionId) &&
    totalRows !== null &&
    validatedRows !== null &&
    validatedRows <= totalRows &&
    confirmationDigest?.split('.')[0] ===
      binding(job, snapshot, validationId, totalRows, validatedRows),
  )
}

type Row = SpreadsheetBatch['rows'][number]
// 错位行保留原宽度，由预检拒绝且不投影到失败报告，防止截断后误判为合法记录。
function alignRow(row: Row, columnOrder?: readonly number[]): Row {
  if (!columnOrder || row.fields.length !== columnOrder.length) {
    return row
  }
  return { ...row, fields: columnOrder.map((index) => row.fields[index]!) }
}

const DB_PAGE = 256
const validatePage = Effect.fnUntraced(function* (
  job: ImportJobRow,
  actor: AuthenticatedUser,
  sheet: string,
  rows: readonly Row[],
) {
  const id = job.attemptId!
  const blocklist = Option.getOrUndefined(
    yield* Effect.serviceOption(EnvService),
  )?.passwordBlocklist
  const candidates = rows.map((row) =>
    row.fields.length === USER_IMPORT_HEADERS.length
      ? validateUserImportRow(row.fields, row.line, Boolean(scopeStrategy))
      : { ok: false as const, field: null, reason: '列数与表头不一致' },
  )
  const parsed = candidates.flatMap((result) => (result.ok ? [result.data] : []))
  const departments = yield* findActiveImportDepartmentsRepo([
    ...new Set(parsed.map((data) => data.departmentCode)),
  ])
  const byDepartment = new Map(departments.map((item) => [item.code, item]))
  const roles = yield* loadActiveImportRolesRepo(parsed.flatMap((data) => data.roleCodes))
  const byRole = new Map(roles.map((item) => [item.code, item]))
  const names = parsed.map((data) => data.username)
  const emails = parsed.flatMap((data) => (data.email ? [data.email] : []))
  const existing = yield* findExistingImportUsersRepo(names, emails)
  const previous = yield* loadPreflightDuplicatesRepo(id, names.map(hashKey), emails.map(hashKey))
  const seenNames = new Set([
    ...existing.flatMap((item) => (item.username ? [hashKey(item.username)] : [])),
    ...previous.map((item) => item.username),
  ])
  const seenEmails = new Set([
    ...existing.flatMap((item) => (item.email ? [hashKey(item.email)] : [])),
    ...previous.map((item) => item.email),
  ])
  const canView = createRowAccessCheck(actor, [
    'import:create',
    IMPORT_JOB_WRITE_PERMISSION[job.jobType],
  ])
  const grantActor = prepareGrantActor(actor)
  const records = rows.map((row, i) => {
    const result = candidates[i]!
    const position = {
      jobId: job.id,
      validationId: id,
      sheet,
      ordinal: row.ordinal,
      line: row.line,
    }
    function reject(code: string, issue: RowIssue) {
      return { ...position, accepted: false, field: issue.field, code, reason: issue.reason }
    }
    if (!result.ok) {
      return reject(result.field ? 'INVALID_FIELD' : 'COLUMN_COUNT', result)
    }
    const data = result.data
    if (listedPassword(data.password, blocklist)) {
      return reject('INVALID_FIELD', {
        field: 'password',
        reason: '请避开常见、公开示例或已泄露的密码',
      })
    }
    const assignment = checkImportAssignments(
      data,
      byDepartment.get(data.departmentCode),
      byRole,
      canView,
      grantActor,
    )
    if ('field' in assignment) {
      return reject('ASSIGNMENT_DENIED', assignment)
    }
    const usernameKey = hashKey(data.username)
    const emailKey = data.email ? hashKey(data.email) : null
    if (seenNames.has(usernameKey)) {
      return reject('DUPLICATE_USERNAME', {
        field: 'username',
        reason: '用户名已存在或在文件中重复',
      })
    }
    if (emailKey && seenEmails.has(emailKey)) {
      return reject('DUPLICATE_EMAIL', { field: 'email', reason: '邮箱已存在或在文件中重复' })
    }
    seenNames.add(usernameKey)
    if (emailKey) {
      seenEmails.add(emailKey)
    }
    return { ...position, accepted: true, usernameKey, emailKey }
  })
  yield* appendImportRecordsRepo(job, records)
  return records
})

export const preflightRows = Effect.fnUntraced(function* (
  job: ImportJobRow,
  snapshotKey: string,
  policy: TransferPolicy,
) {
  const actor = yield* authorizeImportOwner(job)
  const format = yield* requireImportFormat(job.originalFilename)
  let totalRows = 0
  let validatedRows = 0
  const digest = createHash('sha256')
  let columnOrder: number[] | undefined
  const source = yield* readSpreadsheet(
    {
      format,
      policy,
      objectKey: job.sourceObjectKey,
      sizeBytes: job.sourceSize!,
      etag: job.sourceEtag,
      versionId: job.sourceVersionId,
      snapshotKey,
    },
    (batch) =>
      Effect.gen(function* () {
        const match = validateUserImportHeaders(batch.headers, format)
        if (!match.ok) {
          return yield* appError('UNPROCESSABLE_ENTITY', { reason: match.reason })
        }
        columnOrder = match.columnOrder
        for (let i = 0; i < batch.rows.length; i += DB_PAGE) {
          const page = batch.rows.slice(i, i + DB_PAGE)
          const records = yield* validatePage(
            job,
            actor,
            batch.sheet,
            columnOrder ? page.map((row) => alignRow(row, columnOrder)) : page,
          )
          for (const record of records) {
            if (record.ordinal !== ++totalRows) {
              return yield* invalidValidation()
            }
            if (record.accepted) {
              validatedRows++
            }
            digest.update(locationKey(record))
          }
        }
      }),
  )
  const snapshot = columnOrder ? { ...source, columnOrder } : source
  if (
    !totalRows ||
    snapshot.objectKey !== snapshotKey ||
    snapshot.sizeBytes !== job.sourceSize ||
    (!snapshot.etag && !snapshot.versionId)
  ) {
    return yield* invalidValidation()
  }
  const validationId = job.attemptId!
  return {
    snapshot,
    totalRows,
    validatedRows,
    successRows: 0,
    failedRows: totalRows - validatedRows,
    validationId,
    confirmationDigest:
      binding(job, snapshot, validationId, totalRows, validatedRows) + '.' + digest.digest('hex'),
  }
})

/** 先复核整个确认集合与已提交连续前缀。接管不得仅根据一个计数跳行。 */
export const verifyRecords = Effect.fnUntraced(function* (job: ImportJobRow) {
  if (
    !validBinding(job) ||
    !job.snapshot ||
    !job.validationId ||
    !job.totalRows ||
    job.checkpoint > job.totalRows ||
    (job.stage === 'commit' && (!job.confirmedAt || !job.validatedRows))
  ) {
    return yield* invalidValidation()
  }
  let after = 0,
    accepted = 0,
    successful = 0,
    failed = 0
  const digest = createHash('sha256')
  while (after < job.totalRows) {
    const records = yield* pageImportRecordsRepo(job.id, job.validationId, after, DB_PAGE)
    if (!records.length) {
      return yield* invalidValidation()
    }
    for (const record of records) {
      if (
        record.ordinal !== ++after ||
        record.committed !== (record.accepted && record.ordinal <= job.checkpoint) ||
        (!record.accepted && !record.code)
      ) {
        return yield* invalidValidation()
      }
      if (record.accepted) {
        accepted++
      }
      if (record.committed && !record.code) {
        successful++
      }
      if (record.code) {
        failed++
      }
      digest.update(locationKey(record))
    }
  }
  if (
    job.totalRows !== after ||
    job.validatedRows !== accepted ||
    job.successRows !== successful ||
    job.failedRows !== failed ||
    digest.digest('hex') !== job.confirmationDigest?.split('.')[1]
  ) {
    return yield* invalidValidation()
  }
  return job.snapshot
})

const commitRow = Effect.fnUntraced(function* (
  job: ImportJobRow,
  record: ImportRecord,
  fields: readonly string[],
) {
  const result = validateUserImportRow(fields, record.line, Boolean(scopeStrategy))
  if (!result.ok || fields.length !== USER_IMPORT_HEADERS.length) {
    return yield* invalidValidation()
  }
  const data = result.data
  const provisioning = yield* prepareUserProvisioning(data)
  const db = yield* DbService
  yield* db.withTransaction(
    Effect.gen(function* () {
      const current = yield* lockActiveImportRepo(job)
      if (
        current.checkpoint + 1 !== record.ordinal ||
        !validBinding(current) ||
        current.confirmationDigest !== job.confirmationDigest ||
        !current.confirmedAt
      ) {
        return yield* invalidValidation()
      }
      const actor = yield* authorizeImportOwner(job, true)
      const department = yield* lockActiveImportDepartmentRepo(data.departmentCode)
      const roles = yield* loadActiveImportRolesRepo(data.roleCodes, true)
      const assignment = checkImportAssignments(
        data,
        department,
        new Map(roles.map((role) => [role.code, role])),
        createRowAccessCheck(actor, ['import:create', IMPORT_JOB_WRITE_PERMISSION[job.jobType]]),
        prepareGrantActor(actor),
      )
      if ('field' in assignment) {
        yield* commitImportRowRepo(job, record, { ...assignment, code: 'ASSIGNMENT_DENIED' })
        return
      }
      // 用户创建冲突只回滚本行保存点，问题和检查点仍然在同一外层事务内提交。
      const inserted = yield* db
        .withTransaction(
          insertImportedUserRepo({
            provisioning,
            name: data.name,
            ...assignment,
            status: data.status,
          }),
        )
        .pipe(Effect.result)
      if (inserted._tag === 'Failure') {
        const error = inserted.failure
        if (error.code !== 'UNIQUE_VIOLATION' && error.code !== 'DEPENDENCY_IN_USE') {
          return yield* error
        }
        yield* commitImportRowRepo(job, record, {
          field: importConflictField(error),
          code: error.code,
          reason: '用户或关联记录发生冲突',
        })
        return
      }
      yield* commitImportRowRepo(job, record, null)
    }),
  )
})

const replayRows = Effect.fnUntraced(function* <R>(
  job: ImportJobRow,
  policy: TransferPolicy,
  visit: (record: ImportRecord, row: Row) => Effect.Effect<void, AppError, R>,
) {
  yield* authorizeImportOwner(job)
  const snapshot = yield* verifyRecords(job)
  const format = yield* requireImportFormat(job.originalFilename)
  let ordinal = 0
  yield* readSpreadsheet({ ...snapshot, format, policy }, (batch) =>
    Effect.gen(function* () {
      const match = validateUserImportHeaders(batch.headers, format)
      if (!match.ok || JSON.stringify(match.columnOrder) !== JSON.stringify(snapshot.columnOrder)) {
        return yield* invalidValidation()
      }
      for (let i = 0; i < batch.rows.length; i += DB_PAGE) {
        const rows = batch.rows.slice(i, i + DB_PAGE)
        const records = yield* pageImportRecordsRepo(
          job.id,
          job.validationId!,
          ordinal,
          rows.length,
        )
        if (records.length !== rows.length) {
          return yield* invalidValidation()
        }
        for (const [index, row] of rows.entries()) {
          const record = records[index]!
          if (
            row.ordinal !== ++ordinal ||
            record.ordinal !== ordinal ||
            record.line !== row.line ||
            record.sheet !== batch.sheet
          ) {
            return yield* invalidValidation()
          }
          yield* visit(record, alignRow(row, snapshot.columnOrder))
        }
      }
    }),
  )
  if (ordinal !== job.totalRows) {
    return yield* invalidValidation()
  }
})

export const commitRows = Effect.fnUntraced(function* (job: ImportJobRow, policy: TransferPolicy) {
  const db = yield* DbService
  yield* replayRows(job, policy, (record, row) =>
    Effect.gen(function* () {
      if (record.ordinal <= job.checkpoint) {
        return
      }
      if (record.accepted) {
        return yield* commitRow(job, record, row.fields)
      }
      yield* db.withTransaction(
        Effect.gen(function* () {
          const current = yield* lockActiveImportRepo(job)
          if (current.checkpoint + 1 !== record.ordinal) {
            return yield* invalidValidation()
          }
          yield* updateImportJobRepo(job, { checkpoint: record.ordinal })
        }),
      )
    }),
  )
})

const diskFailure = () =>
  appError('INTERNAL_SERVER_ERROR', undefined, { why: '导入报告临时文件写入失败' })

// 打开后立即解除路径关联，进程崩溃也由操作系统回收内容。
const temporaryFile = Effect.fnUntraced(function* () {
  const path = join(tmpdir(), 'verluma-import-' + randomUUID())
  const handle = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => open(path, 'wx+', 0o600), catch: diskFailure }),
    (file) => Effect.promise(() => file.close()),
  )
  yield* Effect.tryPromise({ try: () => unlink(path), catch: diskFailure })
  return handle
})

const cells = z.array(z.string())
async function* reportRows(file: FileHandle) {
  for await (const line of file.readLines({ start: 0, autoClose: false })) {
    yield cells.parse(JSON.parse(line))
  }
}

/** CSV 仅提供问题位置与说明。XLSX 另含清空密码的失败行，两者都在读取器退出后再申请写入名额。 */
export const generateReport = Effect.fnUntraced(function* (
  job: ImportJobRow,
  objectKey: string,
  policy: TransferPolicy,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis
      const format = yield* requireImportFormat(job.originalFilename)
      const reportFormat = importPolicy(job.policy)?.reportFormat
      if (!reportFormat) {
        return yield* invalidValidation()
      }
      // 重读时先为每份输入留足空间。CSV 不另占临时文件，XLSX 剩余空间由解压与报告投影分摊。
      const available =
        policy.maxTempBytes - job.sourceSize! * spreadsheetFormats[format].inputCopies
      const projectionBytes = format === 'xlsx' ? Math.floor(available / 2) : available
      if (
        projectionBytes <= 0 ||
        (reportFormat === 'xlsx' && policy.maxSheets < 2) ||
        (job.failedRows ?? 0) > spreadsheetFormats[reportFormat].maxDataRows
      ) {
        return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
          retryable: false,
          why: '失败报告超出工作簿或临时盘预算',
        })
      }
      const failed = reportFormat === 'xlsx' ? yield* temporaryFile() : undefined
      const issues = yield* temporaryFile()
      let bytes = 0,
        count = 0
      const append = Effect.fnUntraced(function* (handle: FileHandle, row: readonly string[]) {
        const line = JSON.stringify(row) + '\n'
        bytes += Buffer.byteLength(line)
        if (bytes > projectionBytes) {
          return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
            retryable: false,
            why: '报告投影超出临时盘预算',
          })
        }
        yield* Effect.tryPromise({
          try: (signal) => handle.writeFile(line, { signal }),
          catch: diskFailure,
        })
      })
      const bounded = { ...policy, maxTempBytes: policy.maxTempBytes - projectionBytes }
      yield* replayRows(job, bounded, (record, row) =>
        Effect.gen(function* () {
          if (!record.code) {
            return
          }
          count++
          const projection = failed && projectFailureRow(row.fields)
          if (failed && projection) {
            yield* append(failed, projection)
          }
          yield* append(issues, [
            invalidReportCell(record.sheet) ? '首张工作表' : record.sheet,
            String(record.line),
            String(record.ordinal),
            record.code,
            record.field ? USER_IMPORT_HEADERS[USER_IMPORT_FIELDS.indexOf(record.field)]! : '整行',
            (!failed || projection) && record.reason && !invalidReportCell(record.reason)
              ? record.reason
              : '仅提供问题位置，请核对原文件',
          ])
        }),
      )
      if (!count || count !== job.failedRows) {
        return yield* appError('CONFLICT', { resource: '失败报告记录数' })
      }
      const elapsed = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt)
      if (elapsed >= policy.timeoutMs) {
        return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
          retryable: false,
          why: '失败报告执行超时',
        })
      }
      // 读取已完全退出，写入阶段只为实际暂存的报告投影扣减配额。
      return yield* writeSpreadsheet({
        format: reportFormat,
        policy: {
          ...policy,
          maxTempBytes: policy.maxTempBytes - bytes,
          timeoutMs: policy.timeoutMs - elapsed,
        },
        objectKey,
        sheets: [
          ...(failed
            ? [{ name: '失败行', headers: USER_IMPORT_HEADERS, rows: reportRows(failed) }]
            : []),
          {
            name: '错误说明',
            headers: ['工作表', '原始行号', '记录序号', '问题码', '字段', '错误原因'],
            rows: reportRows(issues),
          },
        ],
      })
    }),
  )
})
