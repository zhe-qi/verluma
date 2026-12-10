import { describe, expect, it } from 'vitest'

import {
  IMPORT_JOB_WRITE_PERMISSION,
  buildImportErrorReportDataset,
  evaluateImportErrorReportDownload,
  importJobSourcesFor,
  resolveImportFinalStatus,
  toImportJob,
  validateUserImportRow,
  USER_IMPORT_HEADERS,
} from './logic.ts'

describe('imports 纯函数核心', () => {
  it('跃迁表仅允许 pending 进入 running，failed 等终态不可再回卷重跑', () => {
    expect(importJobSourcesFor('running')).toEqual(['pending'])
    expect(importJobSourcesFor('succeeded')).toEqual(['running'])
    expect(importJobSourcesFor('partial_failed')).toEqual(['running'])
    expect(importJobSourcesFor('failed')).toEqual(['running'])
    expect(importJobSourcesFor('pending')).toEqual([])
  })

  it('users 导入写权限映射为 user:write', () => {
    expect(IMPORT_JOB_WRITE_PERMISSION.users).toBe('user:write')
  })

  it('仅登记了错误报告资源时才允许下载', () => {
    expect(evaluateImportErrorReportDownload({ errorResourceId: 'res-1' })).toEqual({
      kind: 'ready',
      resourceId: 'res-1',
    })
    expect(evaluateImportErrorReportDownload({ errorResourceId: null })).toEqual({
      kind: 'no_error_report',
    })
  })

  it('示例行通过校验并拆出单个角色编码', () => {
    const result = validateUserImportRow(
      ['zhangsan', '张三', '', 'InitPass!2026', 'RD', 'member', 'active'],
      2,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) {
      throw new Error('示例行应通过校验')
    }
    expect(result.data.username).toBe('zhangsan')
    expect(result.data.departmentCode).toBe('RD')
    expect(result.data.roleCodes).toEqual(['member'])
    expect(result.data.status).toBe('active')
  })

  it('角色编码按逗号拆分、去空白并去重', () => {
    const row = [
      'lisi',
      '李四',
      'lisi@example.com',
      'InitPass!2026',
      'RD',
      ' member , admin ,member ',
      'active',
    ]
    const result = validateUserImportRow(row, 3)
    expect(result.ok).toBe(true)
    if (!result.ok) {
      throw new Error('合法行应通过校验')
    }
    expect(result.data.roleCodes).toEqual(['member', 'admin'])
  })

  it('非法邮箱返回失败且携带行号与原始行', () => {
    const row = ['wangwu', '王五', 'not-an-email', 'InitPass!2026', 'RD', 'member', 'active']
    const result = validateUserImportRow(row, 5)
    expect(result.ok).toBe(false)
    if (result.ok) {
      throw new Error('非法邮箱不应通过校验')
    }
    expect(result.rowNumber).toBe(5)
    expect(result.rawRow).toBe(row)
    expect(result.field).toBe('email')
    expect(result.reason.length).toBeGreaterThan(0)
  })

  it('非法状态枚举被拒绝', () => {
    const row = [
      'zhaoliu',
      '赵六',
      'zhaoliu@example.com',
      'InitPass!2026',
      'RD',
      'member',
      'frozen',
    ]
    expect(validateUserImportRow(row, 6).ok).toBe(false)
  })

  it('错误报告清空初始密码列并追加行号与错误原因', () => {
    const dataset = buildImportErrorReportDataset([
      {
        ok: false,
        rowNumber: 9,
        rawRow: ['u', '姓名', 'u@example.com', 'Secret!2026', 'RD', 'member', 'active'],
        reason: '部门不存在',
      },
    ])
    expect(dataset.headers).toEqual([...USER_IMPORT_HEADERS, '行号', '错误原因'])
    expect(dataset.rows[0]?.[3]).toBe('')
    expect(dataset.rows[0]?.[dataset.rows[0].length - 2]).toBe('9')
    expect(dataset.rows[0]?.at(-1)).toBe('部门不存在')
  })

  it('终态判定：空批与全成功为 succeeded，全失败为 failed，否则 partial_failed', () => {
    expect(resolveImportFinalStatus(0, 0, 0)).toBe('succeeded')
    expect(resolveImportFinalStatus(5, 5, 0)).toBe('succeeded')
    expect(resolveImportFinalStatus(5, 0, 5)).toBe('failed')
    expect(resolveImportFinalStatus(5, 3, 2)).toBe('partial_failed')
  })

  it('toImportJob 将时间统一转 ISO 8601 且 null 保持 null', () => {
    const at = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000)
    const dto = toImportJob({
      id: 'job-1',
      ownerId: 'owner-1',
      departmentId: null,
      jobType: 'users',
      status: 'succeeded',
      originalFilename: 'users.xlsx',
      sourceObjectKey: 'imports/2026/01/01/obj',
      totalRows: 3,
      successRows: 3,
      failedRows: 0,
      errorResourceId: null,
      errorMessage: null,
      completedAt: at,
      createdAt: at,
      updatedAt: at,
    })
    expect(dto.completedAt).toBe(at.toString())
    expect(dto.createdAt).toBe(at.toString())
    expect(dto.updatedAt).toBe(at.toString())
    expect(dto.errorResourceId).toBeNull()
  })
})
