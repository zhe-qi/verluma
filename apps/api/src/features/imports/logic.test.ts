import { describe, expect, it } from 'vitest'

import {
  IMPORT_JOB_WRITE_PERMISSION,
  USER_IMPORT_HEADERS,
  evaluateImportFileType,
  validateUserImportHeaders,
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
    expect(result).toMatchObject({
      ok: false,
      field: 'password',
      reason: expect.stringContaining('初始密码须为 15 至 128 个字符'),
    })
    expect(JSON.stringify(result)).not.toContain(password)
  })

  it('截断行只反馈首个错误列，空白邮箱归一为空值，部门可按模块要求省略', () => {
    const row = ['member', '成员', '  ', 'InitFixture!2026', '  ', 'member', 'active']
    for (const [length, field] of [
      [0, 'username'],
      [1, 'name'],
      [2, 'password'],
      [3, 'password'],
      [4, 'status'],
      [5, 'status'],
      [6, 'status'],
    ] as const) {
      expect(validateUserImportRow(row.slice(0, length), 8)).toMatchObject({
        ok: false,
        rowNumber: 8,
        field,
      })
    }
    expect(validateUserImportRow(row, 8)).toEqual({
      ok: false,
      rowNumber: 8,
      field: 'departmentCode',
      reason: '部门编码不能为空',
    })
    expect(validateUserImportRow(row, 8, false)).toMatchObject({
      ok: true,
      data: { email: null, departmentCode: '' },
    })
    expect(validateUserImportRow(row.with(2, '  member@example.com  '), 8, false)).toMatchObject({
      ok: true,
      data: { email: 'member@example.com' },
    })
    expect(
      validateUserImportRow(
        row.with(5, Array.from({ length: 101 }, (_, i) => 'r' + i).join(',')),
        8,
        false,
      ),
    ).toMatchObject({ ok: false, field: 'roleCodes', reason: '每个用户最多分配 100 个角色' })
  })

  it('Excel 仅对允许的长英文标题容忍一次增删或替换', () => {
    const headers: string[] = [...USER_IMPORT_HEADERS]
    for (const [index, label] of [
      [0, 'username'],
      [0, 'usernme'],
      [0, 'userrname'],
      [0, 'usernXme'],
      [1, 'fullnme'],
      [2, 'email__--address'],
    ] as const) {
      expect(validateUserImportHeaders(headers.with(index, label), 'xlsx')).toEqual({
        ok: true,
        columnOrder: [0, 1, 2, 3, 4, 5, 6],
      })
    }
    for (const [index, label] of [
      [1, 'unrelated'],
      [1, 'x'.repeat(101)],
      [0, 'usernXmx'],
      [0, 'username1'],
      [0, '1username'],
      [0, 'accounx'],
      [3, 'initialpassworr'],
      [4, 'departmentcod'],
      [5, 'rolecodex'],
      [6, 'accountstatu'],
    ] as const) {
      expect(validateUserImportHeaders(headers.with(index, label), 'xlsx').ok).toBe(false)
    }
    expect(
      validateUserImportHeaders(headers.with(0, 'user' + '_'.repeat(92) + 'name'), 'xlsx').ok,
    ).toBe(true)
    expect(
      validateUserImportHeaders(headers.with(0, 'user' + '_'.repeat(93) + 'name'), 'xlsx').ok,
    ).toBe(false)
    expect(validateUserImportHeaders(headers.with(0, 'login'), 'csv')).toEqual({
      ok: false,
      reason: 'CSV 表头与系统模板不一致，请按模板顺序填写',
    })
  })

  it('CSV 不接受补齐空列，文件后缀和 MIME 忽略大小写但不能混用', () => {
    expect(validateUserImportHeaders([...USER_IMPORT_HEADERS, ''], 'csv').ok).toBe(false)
    expect(evaluateImportFileType('USERS.CSV', 'TEXT/CSV')).toEqual({ ok: true })
    expect(evaluateImportFileType('users.xlsx', 'text/plain')).toEqual({
      ok: false,
      reason: '导入文件的 MIME 类型与扩展名不匹配',
    })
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
    expect(result.reason).toBe('邮箱格式或长度不符合要求')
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
    for (const cell of ['😀'.repeat(16383) + 'x', '\n'.repeat(253)]) {
      expect(projectFailureRow([cell, ...row.slice(1)])?.[0]).toBe(cell)
    }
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
