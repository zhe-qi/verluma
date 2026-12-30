import { describe, expect, it } from 'vitest'

import { EXPORT_JOB_STATUSES } from '@verluma/contract/enums'

import {
  authorizedExportScope,
  canDownloadExport,
  exportAttemptLimit,
  exportHeaders,
  FULL_USER_EXPORT_VERSION_FIELD,
  PROPOSAL_VERSION_FIELD,
  readUsersListExport,
  recordUsersListExport,
  toExportJob,
  evaluateExportJobDownload,
  exportJobSourcesFor,
  parseExportFilters,
  recordExportScope,
} from './logic.ts'

describe('exports 纯函数核心', () => {
  const ownerId = '0195b4e2-0000-7000-8000-000000000001'
  const rd = '0195b4e2-0000-7000-8000-000000000002'
  const ops = '0195b4e2-0000-7000-8000-000000000003'
  const self = { kind: 'SELF', ownerId } as const
  const single = { kind: 'DEPT', ownerId, departmentId: rd } as const
  const both = { kind: 'DEPT_SET', ownerId, departmentIds: [rd, ops] } as const
  const all = { kind: 'ALL' } as const

  it('扩权不放大冻结范围，缩权后必须仍覆盖全部原部门和本人', () => {
    const job = { jobType: 'users', filters: recordExportScope(null, single) } as const
    expect(authorizedExportScope(job, both)).toEqual(single)
    expect(authorizedExportScope(job, all)).toEqual(single)
    expect(authorizedExportScope(job, self)).toBeNull()
    expect(authorizedExportScope(job, { ...single, ownerId: ops })).toBeNull()
    expect(authorizedExportScope(job, { ...single, departmentId: ops })).toBeNull()
    const multi = { ...job, filters: recordExportScope(null, both) }
    expect(authorizedExportScope(multi, { ...both, departmentIds: [ops, rd] })).toEqual(both)
    expect(canDownloadExport(multi, single)).toBe(false)
    expect(canDownloadExport(multi, { ...both, departmentIds: [rd] })).toBe(false)
    expect(
      authorizedExportScope({ ...job, filters: recordExportScope(null, self) }, single),
    ).toEqual(self)
    expect(
      authorizedExportScope({ ...job, filters: recordExportScope(null, all) }, both),
    ).toBeNull()
  })

  it('字典和参数仍需当前授权，日志导出则必须有有效的冻结快照', () => {
    for (const jobType of ['dicts', 'params'] as const) {
      expect(authorizedExportScope({ jobType, filters: null }, self)).toEqual(all)
      expect(canDownloadExport({ jobType, filters: null }, { kind: 'NONE' })).toBe(false)
    }
    for (const jobType of ['login_logs', 'audit_logs'] as const) {
      expect(canDownloadExport({ jobType, filters: null }, all)).toBe(false)
      expect(canDownloadExport({ jobType, filters: recordExportScope(null, single) }, self)).toBe(
        false,
      )
    }
  })

  it('审批任务多一次领取机会，普通任务仍为六次', () => {
    expect(exportAttemptLimit({ approvalId: null })).toBe(6)
    expect(exportAttemptLimit({ approvalId: rd })).toBe(7)
  })

  it('列表导出保留列顺序和公开筛选，返回任务时剥离内部快照', () => {
    const at = Temporal.Instant.fromEpochMilliseconds(1700000000000)
    const row = {
      id: ops,
      ownerId,
      departmentId: null,
      jobType: 'users',
      stage: 'done',
      attempts: 1,
      approvalId: null,
      deadlineAt: null,
      status: 'failed',
      format: 'xlsx',
      resourceId: null,
      rowCount: null,
      errorCode: null,
      errorMessage: null,
      completedAt: at,
      createdAt: at,
      updatedAt: at,
    } as const
    const input = {
      format: row.format,
      filters: { status: 'active' as const },
      columns: ['status' as const, 'username' as const],
    }
    const selection = recordUsersListExport(input)
    const filters = { ...recordExportScope(selection, single), [FULL_USER_EXPORT_VERSION_FIELD]: 1 }
    expect(readUsersListExport(filters, row.format)).toMatchObject({ success: true, data: input })
    expect(exportHeaders('users', input.columns)).toEqual(['状态', '用户名'])
    expect(toExportJob({ ...row, filters })).toMatchObject({
      filters: input.filters,
      columns: input.columns,
    })
    for (const internal of [
      recordExportScope(null, self),
      { [PROPOSAL_VERSION_FIELD]: 1 },
      { [FULL_USER_EXPORT_VERSION_FIELD]: 1 },
    ]) {
      expect(toExportJob({ ...row, filters: internal }).filters).toBeNull()
    }
    const invalid = { _userListColumns: ['status', 'status'] }
    expect(readUsersListExport(invalid, row.format)?.success).toBe(false)
    expect(toExportJob({ ...row, filters: invalid })).toMatchObject({
      filters: null,
      columns: undefined,
    })
    expect(readUsersListExport(null, row.format)).toBeUndefined()
  })

  it('按操作导出只接受有版本的有效范围，旧快照与空集即使当前拥有全部范围也不能重签', () => {
    const job = { jobType: 'users', filters: recordExportScope(null, all) } as const
    expect(canDownloadExport(job, all)).toBe(true)
    expect(canDownloadExport({ ...job, filters: { _exportScope: all } }, all)).toBe(false)
    expect(canDownloadExport({ ...job, filters: null }, all)).toBe(false)
    expect(canDownloadExport(job, { kind: 'NONE' })).toBe(false)
  })
  it('穷举导出状态的前置状态：领取、完成、失败与重试', () => {
    const sources = {
      pending: ['running'],
      running: ['pending'],
      succeeded: ['running'],
      failed: ['running'],
    } as const
    for (const target of EXPORT_JOB_STATUSES) {
      expect(exportJobSourcesFor(target)).toEqual(sources[target])
    }
  })

  it('仅 succeeded 且已登记产物资源时返回 ready 决策，否则返回 not_ready 冲突上下文', () => {
    expect(evaluateExportJobDownload({ status: 'succeeded', resourceId: 'res-1' })).toEqual({
      kind: 'ready',
      resourceId: 'res-1',
    })
    expect(evaluateExportJobDownload({ status: 'succeeded', resourceId: null })).toEqual({
      kind: 'not_ready',
      from: 'succeeded',
      to: 'succeeded',
    })
    expect(evaluateExportJobDownload({ status: 'running', resourceId: 'res-1' })).toEqual({
      kind: 'not_ready',
      from: 'running',
      to: 'succeeded',
    })
  })

  it('不采纳继承的筛选条件或选择列，非法筛选值直接剥离', () => {
    const inherited = {}
    Object.setPrototypeOf(inherited, { status: 'disabled', _userListColumns: ['status'] })
    expect(parseExportFilters('users', inherited).filter).not.toHaveProperty('status')
    expect(readUsersListExport(inherited, 'csv')).toBeUndefined()
    expect(parseExportFilters('users', { status: 42 }).filter).not.toHaveProperty('status')
  })

  it('parseExportFilters 按业务类型白名单清洗筛选条件，未知与非法字段安全剥离', () => {
    expect(
      parseExportFilters('params', {
        isPublic: true,
        valueType: 'string',
        keyword: '  site  ',
        injected: 'DROP TABLE',
      }),
    ).toEqual({
      kind: 'params',
      filter: { isPublic: true, valueType: 'string', keyword: 'site' },
    })

    expect(
      parseExportFilters('users', {
        departmentId: 'not-a-uuid',
        status: 'invalid',
        keyword: 'admin',
      }),
    ).toEqual({
      kind: 'users',
      filter: { departmentId: undefined, status: undefined, keyword: 'admin' },
    })
  })
})
