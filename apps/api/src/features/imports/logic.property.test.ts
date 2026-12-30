import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  USER_IMPORT_HEADERS,
  projectFailureRow,
  evaluateImportFileType,
  resolveImportFinalStatus,
  validateUserImportHeaders,
  validateUserImportRow,
} from './logic.ts'

const VALID_ROW = ['zhangsan', '张三', '', 'InitFixture!2026', 'RD', 'member', 'active'] as const
const PASSWORD_COLUMN_INDEX = 3

const HEADER_PADDING = fc.constantFrom('', ' ', '  ', '\t')

const rawRowArb = fc.array(fc.string(), { minLength: 7, maxLength: 10 })

describe('imports logic（property-based）', () => {
  it('validateUserImportHeaders 对逐列 trim 后的标准表头恒通过', async () => {
    await fc.assert(
      fc.property(fc.array(HEADER_PADDING, { minLength: 7, maxLength: 7 }), (paddings) => {
        const headers = USER_IMPORT_HEADERS.map(
          (header, index) => `${paddings[index] ?? ''}${header}${paddings[index] ?? ''}`,
        )
        expect(validateUserImportHeaders(headers, 'xlsx')).toEqual({ ok: true })
        expect(validateUserImportHeaders(headers, 'csv').ok).toBe(true)
      }),
    )
  })

  it('validateUserImportHeaders 允许解析器在末尾补齐的空列', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 5 }), (extra) => {
        const headers = [...USER_IMPORT_HEADERS, ...Array.from<string>({ length: extra }).fill('')]
        expect(validateUserImportHeaders(headers, 'csv').ok).toBe(extra === 0)
        expect(validateUserImportHeaders(headers, 'xlsx')).toEqual({ ok: true })
      }),
    )
  })

  it('Excel 按表头恢复任意列序，CSV 仍严格使用模板顺序', async () => {
    await fc.assert(
      fc.property(fc.shuffledSubarray([...USER_IMPORT_HEADERS], { minLength: 7 }), (headers) => {
        const order = USER_IMPORT_HEADERS.map((header) => headers.indexOf(header))
        const standard = order.every((column, index) => column === index)
        expect(validateUserImportHeaders(headers, 'xlsx')).toEqual(
          standard ? { ok: true } : { ok: true, columnOrder: order },
        )
        expect(validateUserImportHeaders(headers, 'csv').ok).toBe(standard)
      }),
    )
  })

  it('Excel 识别常见别名、全角符号及长英文标题的单字符差异，拒绝重复和不明确的敏感列', () => {
    const headers = [
      '初始密码',
      'Full_Name',
      '登录账号',
      'Email Adress',
      '部门代码',
      '角色编码（逗号分隔）',
      'STATUS',
    ]
    expect(validateUserImportHeaders(headers, 'xlsx')).toEqual({
      ok: true,
      columnOrder: [2, 1, 3, 0, 4, 5, 6],
    })
    expect(validateUserImportHeaders(headers, 'csv').ok).toBe(false)
    for (const [index, label] of [
      [0, 'passwrd'],
      [1, '用户名'],
      [2, ''],
      [3, 'id'],
      [4, '部门名称'],
      [5, 'roleCods'],
      [6, 'statu'],
    ] as const) {
      expect(validateUserImportHeaders(headers.with(index, label), 'xlsx').ok).toBe(false)
    }
  })

  it('validateUserImportHeaders 拒绝缺列、未知列与多余非空列', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: USER_IMPORT_HEADERS.length - 1 }), (index) => {
        const missing = USER_IMPORT_HEADERS.filter((_, position) => position !== index)
        expect(validateUserImportHeaders(missing, 'xlsx').ok).toBe(false)

        const renamed: string[] = [...USER_IMPORT_HEADERS]
        renamed[index] = `${USER_IMPORT_HEADERS[index] ?? ''}x`
        expect(validateUserImportHeaders(renamed, 'xlsx').ok).toBe(false)

        const withExtra = [...USER_IMPORT_HEADERS, '多余列']
        expect(validateUserImportHeaders(withExtra, 'xlsx').ok).toBe(false)
      }),
    )
  })

  it.each([99, 100, 101])('角色数上限只计算去重后的 %i 个编码', (count) => {
    const codes = Array.from({ length: count }, (_, i) => 'r' + i)
    const row: string[] = [...VALID_ROW]
    row[5] = [...codes, ' r0 ', '', 'r2'].join(',')
    const result = validateUserImportRow(row, 2)
    const expected =
      count === 101
        ? { ok: false, field: 'roleCodes', rowNumber: 2 }
        : { ok: true, data: { roleCodes: codes } }
    expect(result).toMatchObject(expected)
  })

  it('合法行按首次出现顺序去重，单字段错误指向原始行与对应列', async () => {
    const roles = fc.uniqueArray(fc.integer({ min: 0, max: 999 }), { minLength: 1, maxLength: 30 })
    const broken = fc.constantFrom(
      [0, 'username', ''] as const,
      [2, 'email', 'invalid'] as const,
      [3, 'password', 'x'] as const,
      [4, 'departmentCode', '  '] as const,
      [6, 'status', 'invalid'] as const,
    )
    await fc.assert(
      fc.property(
        roles,
        fc.integer({ min: 2, max: 10_000 }),
        broken,
        (ids, rowNumber, [column, field, value]) => {
          const codes = ids.map((id) => 'r' + id)
          const row: string[] = [...VALID_ROW]
          row[0] = 'member' + rowNumber
          row[5] = codes.map((code) => ' ' + code + ',,' + code + ' ').join(',')
          expect(validateUserImportRow(row, rowNumber)).toMatchObject({
            ok: true,
            data: { roleCodes: codes, password: VALID_ROW[PASSWORD_COLUMN_INDEX] },
          })
          row[column] = value
          expect(validateUserImportRow(row, rowNumber)).toMatchObject({
            ok: false,
            field,
            rowNumber,
            reason: expect.stringMatching(/.+/),
          })
        },
      ),
    )
  })

  it('projectFailureRow 恒清空初始密码列且行宽与表头一致', async () => {
    await fc.assert(
      fc.property(fc.array(rawRowArb, { maxLength: 20 }), (failedRows) => {
        for (const failed of failedRows) {
          const cells = projectFailureRow(failed)
          const expected =
            failed.length === USER_IMPORT_HEADERS.length
              ? failed.map((v, i) => (i === PASSWORD_COLUMN_INDEX ? '' : v))
              : null
          expect(cells).toEqual(expected)
        }
      }),
    )
  })

  it('resolveImportFinalStatus 与行数构成保持穷尽一致', async () => {
    await fc.assert(
      fc.property(fc.nat({ max: 5_000 }), fc.nat({ max: 5_000 }), (successRows, failedRows) => {
        const totalRows = successRows + failedRows
        const status = resolveImportFinalStatus(totalRows, successRows, failedRows)
        const expected =
          failedRows === 0
            ? 'succeeded'
            : successRows === 0 || totalRows === 0
              ? 'failed'
              : 'partial_failed'
        expect(status).toBe(expected)
      }),
    )
  })

  it('evaluateImportFileType 仅放行扩展名与 MIME 相匹配的 csv / xlsx', async () => {
    const csvMimeArb = fc.constantFrom(
      'text/csv',
      'application/csv',
      'text/plain',
      'application/octet-stream',
    )
    const xlsxMimeArb = fc.constantFrom(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
      'application/octet-stream',
    )
    await fc.assert(
      fc.property(csvMimeArb, (mimeType) => {
        expect(evaluateImportFileType('users.csv', mimeType).ok).toBe(true)
      }),
    )
    await fc.assert(
      fc.property(xlsxMimeArb, (mimeType) => {
        expect(evaluateImportFileType('users.xlsx', mimeType).ok).toBe(true)
      }),
    )
    await fc.assert(
      fc.property(fc.string(), fc.string(), (filename, mimeType) => {
        const decision = evaluateImportFileType(filename, mimeType)
        const lowerName = filename.toLowerCase()
        const supported = lowerName.endsWith('.csv') || lowerName.endsWith('.xlsx')
        // 非受支持扩展名必须失败；受支持扩展名的结论交由正向用例覆盖
        expect(supported || !decision.ok).toBe(true)
      }),
    )
    expect(evaluateImportFileType('users.csv', 'image/png').ok).toBe(false)
    expect(evaluateImportFileType('users.xlsx', 'text/csv').ok).toBe(false)
    expect(evaluateImportFileType('users.exe', 'application/octet-stream').ok).toBe(false)
  })

  it('evaluateImportFileType 失败原因恒为非空中文提示', async () => {
    await fc.assert(
      fc.property(fc.string(), fc.string(), (filename, mimeType) => {
        const decision = evaluateImportFileType(filename, mimeType)
        expect(decision.ok || decision.reason.length > 0).toBe(true)
      }),
    )
  })
})
