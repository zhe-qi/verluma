import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  USER_IMPORT_HEADERS,
  buildImportErrorReportDataset,
  evaluateImportFileType,
  resolveImportFinalStatus,
  validateUserImportHeaders,
  validateUserImportRow,
  type ImportFailedRow,
} from './logic.ts'

const VALID_ROW = ['zhangsan', '张三', '', 'InitPass!2026', 'RD', 'member', 'active'] as const
const PASSWORD_COLUMN_INDEX = 3

const HEADER_PADDING = fc.constantFrom('', ' ', '  ', '\t')

const rawRowArb = fc.array(fc.string(), { minLength: 7, maxLength: 10 })

const failedRowArb: fc.Arbitrary<ImportFailedRow> = fc.record({
  ok: fc.constant(false as const),
  field: fc.constant('username' as const),
  rowNumber: fc.integer({ min: 2, max: 10_000 }),
  rawRow: rawRowArb,
  reason: fc.string(),
})

describe('imports logic（property-based）', () => {
  it('validateUserImportHeaders 对逐列 trim 后的标准表头恒通过', () => {
    fc.assert(
      fc.property(fc.array(HEADER_PADDING, { minLength: 7, maxLength: 7 }), (paddings) => {
        const headers = USER_IMPORT_HEADERS.map(
          (header, index) => `${paddings[index] ?? ''}${header}${paddings[index] ?? ''}`,
        )
        expect(validateUserImportHeaders(headers)).toEqual({ ok: true })
      }),
    )
  })

  it('validateUserImportHeaders 允许解析器在末尾补齐的空列', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 5 }), (extra) => {
        const headers = [...USER_IMPORT_HEADERS, ...Array.from<string>({ length: extra }).fill('')]
        expect(validateUserImportHeaders(headers)).toEqual({ ok: true })
      }),
    )
  })

  it('validateUserImportHeaders 拒绝缺列、错序、改名与多余非空列', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: USER_IMPORT_HEADERS.length - 1 }), (index) => {
        const missing = USER_IMPORT_HEADERS.filter((_, position) => position !== index)
        expect(validateUserImportHeaders(missing).ok).toBe(false)

        const renamed: string[] = [...USER_IMPORT_HEADERS]
        renamed[index] = `${USER_IMPORT_HEADERS[index] ?? ''}x`
        expect(validateUserImportHeaders(renamed).ok).toBe(false)

        const withExtra = [...USER_IMPORT_HEADERS, '多余列']
        expect(validateUserImportHeaders(withExtra).ok).toBe(false)
      }),
    )
  })

  it('validateUserImportRow 对合法示例行恒通过并保持密码与角色拆分不变量', () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 10_000 }), (rowNumber) => {
        const result = validateUserImportRow(VALID_ROW, rowNumber)
        expect(result.ok).toBe(true)
        if (!result.ok) {
          return
        }
        expect(result.data.password).toBe(VALID_ROW[PASSWORD_COLUMN_INDEX])
        expect(new Set(result.data.roleCodes).size).toBe(result.data.roleCodes.length)
      }),
    )
  })

  it('validateUserImportRow 失败时携带原始行与行号，成功时角色编码去重且已 trim', () => {
    fc.assert(
      fc.property(rawRowArb, fc.integer({ min: 2, max: 10_000 }), (rawRow, rowNumber) => {
        const result = validateUserImportRow(rawRow, rowNumber)
        const expectedRoleCodes = [
          ...new Set(
            (rawRow[5] ?? '')
              .split(',')
              .map((code) => code.trim())
              .filter((code) => code.length > 0),
          ),
        ]
        const invariantsHold = result.ok
          ? result.data.roleCodes.length === expectedRoleCodes.length &&
            result.data.roleCodes.every((code, index) => code === expectedRoleCodes[index]) &&
            result.data.password === (rawRow[3] ?? '')
          : result.rowNumber === rowNumber && result.rawRow === rawRow && result.reason.length > 0
        expect(invariantsHold).toBe(true)
      }),
    )
  })

  it('buildImportErrorReportDataset 恒清空初始密码列且行宽与表头一致', () => {
    fc.assert(
      fc.property(fc.array(failedRowArb, { maxLength: 20 }), (failedRows) => {
        const dataset = buildImportErrorReportDataset(failedRows)
        expect(dataset.headers).toEqual([...USER_IMPORT_HEADERS, '行号', '错误原因'])
        dataset.rows.forEach((row, index) => {
          expect(row.length).toBe(dataset.headers.length)
          expect(row[PASSWORD_COLUMN_INDEX]).toBe('')
          expect(row[row.length - 2]).toBe(String(failedRows[index]?.rowNumber))
          expect(row.at(-1)).toBe(failedRows[index]?.reason)
        })
      }),
    )
  })

  it('resolveImportFinalStatus 与行数构成保持穷尽一致', () => {
    fc.assert(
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

  it('evaluateImportFileType 仅放行扩展名与 MIME 相匹配的 csv / xlsx', () => {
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
    fc.assert(
      fc.property(csvMimeArb, (mimeType) => {
        expect(evaluateImportFileType('users.csv', mimeType).ok).toBe(true)
      }),
    )
    fc.assert(
      fc.property(xlsxMimeArb, (mimeType) => {
        expect(evaluateImportFileType('users.xlsx', mimeType).ok).toBe(true)
      }),
    )
    fc.assert(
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

  it('evaluateImportFileType 失败原因恒为非空中文提示', () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (filename, mimeType) => {
        const decision = evaluateImportFileType(filename, mimeType)
        expect(decision.ok || decision.reason.length > 0).toBe(true)
      }),
    )
  })
})
