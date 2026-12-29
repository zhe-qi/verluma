import { describe, expect, it } from 'vitest'

import {
  IMPORT_JOB_WRITE_PERMISSION,
  projectFailureRow,
  importJobSourcesFor,
  resolveImportFinalStatus,
  toImportJob,
  validateUserImportRow,
} from './logic.ts'

describe('imports 纯函数核心', () => {
  it('跃迁表仅允许 pending 进入 running，failed 等终态不可再回卷重跑', () => {
    expect(importJobSourcesFor('running')).toEqual(['pending'])
    expect(importJobSourcesFor('succeeded')).toEqual(['running'])
    expect(importJobSourcesFor('partial_failed')).toEqual(['pending', 'running'])
    expect(importJobSourcesFor('failed')).toEqual(['pending', 'running'])
    expect(importJobSourcesFor('pending')).toEqual(['running'])
  })

  it('users 导入写权限映射为 user:write', () => {
    expect(IMPORT_JOB_WRITE_PERMISSION.users).toBe('user:write')
  })

  it.each([
    '123456789012345',
    'passwordpassword',
    '１２３４５６７８９０１２３４５',
    '🔵'.repeat(10),
    'OldPass!2026',
  ])('导入预检拒绝常见或过短的新密码 %s', (password) => {
    const result = validateUserImportRow(
      ['member', '成员', '', password, 'RD', 'member', 'active'],
      2,
    )
    expect(result).toMatchObject({ ok: false, field: 'password' })
    expect(JSON.stringify(result)).not.toContain(password)
  })

  it('示例行通过校验并拆出单个角色编码', () => {
    const result = validateUserImportRow(
      ['zhangsan', '张三', '', 'InitFixture!2026', 'RD', 'member', 'active'],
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
      'InitFixture!2026',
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

  it('非法邮箱仅返回行号与错误字段，失败结果不带原始行和密码', () => {
    const row = ['wangwu', '王五', 'not-an-email', 'InitFixture!2026', 'RD', 'member', 'active']
    const result = validateUserImportRow(row, 5)
    expect(result.ok).toBe(false)
    if (result.ok) {
      throw new Error('非法邮箱不应通过校验')
    }
    expect(result.rowNumber).toBe(5)
    expect(result).not.toHaveProperty('rawRow')
    expect(JSON.stringify(result)).not.toContain(row[3])
    expect(result.field).toBe('email')
    expect(result.reason.length).toBeGreaterThan(0)
  })

  it('非法状态枚举被拒绝', () => {
    const row = [
      'zhaoliu',
      '赵六',
      'zhaoliu@example.com',
      'InitFixture!2026',
      'RD',
      'member',
      'frozen',
    ]
    expect(validateUserImportRow(row, 6).ok).toBe(false)
  })

  it('失败报告清空密码，错位或超出 XLSX 单格预算时不投影整行', () => {
    const row = ['u', '姓名', 'u@example.com', 'Secret!2026', 'RD', 'member', 'active']
    expect(projectFailureRow(row)).toEqual([
      'u',
      '姓名',
      'u@example.com',
      '',
      'RD',
      'member',
      'active',
    ])
    expect(projectFailureRow(row.slice(1))).toBeNull()
    expect(projectFailureRow([...row, 'x'])).toBeNull()
    expect(projectFailureRow(['😀'.repeat(16384), ...row.slice(1)])).toBeNull()
    expect(projectFailureRow(['\n'.repeat(254), ...row.slice(1)])).toBeNull()
    for (const invalid of ['\ufffe', '\uffff', '\ud800', '\udc00', '\0', '\u000b', '\u001f']) {
      expect(projectFailureRow([invalid, ...row.slice(1)])).toBeNull()
    }
    const valid = '\t\r\n\ufffd😀'
    expect(projectFailureRow([valid, ...row.slice(1)])?.[0]).toBe(valid)
  })

  it('报告跳过 Excelize 会丢弃的代理项转义字面量，保留相邻范围和真实表情', () => {
    const row = ['u', '姓名', 'u@example.com', 'Secret!2026', 'RD', 'member', 'active']
    for (const text of ['hello_xD800_world', '_xD83D__xDC00_', '_xdfff_', '_xDBfF_']) {
      expect(projectFailureRow([text, ...row.slice(1)])).toBeNull()
    }
    for (const text of ['列_xD7FF_', '编号_xE000_', '_XD800_', '😀']) {
      expect(projectFailureRow([text, ...row.slice(1)])?.[0]).toBe(text)
    }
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
      stage: 'done',
      reportStatus: 'none',
      deadlineAt: null,
      validationId: null,
      validatedRows: 3,
      attempts: 1,
      errorCode: null,
      checkpoint: 3,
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
