import type { ExportFileFormat } from '@verluma/contract'

export const XLSX_MAX_ROWS = 1_048_576

export const spreadsheetFormats = {
  csv: { mimeType: 'text/csv', inputCopies: 1, maxDataRows: Number.MAX_SAFE_INTEGER },
  xlsx: {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    // API 与 Go 各保留一份输入，工作表首行留给表头。
    inputCopies: 2,
    maxDataRows: XLSX_MAX_ROWS - 1,
  },
} as const satisfies Record<
  ExportFileFormat,
  {
    mimeType: string
    inputCopies: number
    maxDataRows: number
  }
>
