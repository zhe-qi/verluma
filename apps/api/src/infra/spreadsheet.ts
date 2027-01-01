import { ExcelizeError, checkExcelize, readRows, writeRows } from '@verluma/excelize'

import type { SheetLimits } from './table-components.ts'

export { readStructuredRows, type StructuredCell } from '@verluma/excelize'

export const workbook = {
  check: checkExcelize,
  readRows,
  writeRows,
  reason: (
    error: unknown,
    policy: Pick<SheetLimits, 'maxUnzipBytes' | 'maxColumns' | 'maxSheets' | 'maxCells'>,
  ) => (error instanceof ExcelizeError ? preflightReason(error, policy) : undefined),
}

function preflightReason(
  error: ExcelizeError,
  policy: Pick<SheetLimits, 'maxUnzipBytes' | 'maxColumns' | 'maxSheets' | 'maxCells'>,
) {
  switch (error.reason) {
    case 'ZIP_INVALID':
      return 'Excel ZIP 目录或条目无效'
    case 'ZIP_ENTRIES':
      return 'Excel ZIP 条目数量超过上限 1024 个'
    case 'ZIP_OVERLAP':
      return 'Excel ZIP 条目区间重叠或不连续'
    case 'ZIP_OR_XML':
      return 'Excel ZIP 或 XML 结构无效或已损坏'
    case 'XML_INVALID':
      return 'Excel 工作表 XML 结构无效或已损坏'
    case 'ROW_MISMATCH':
      return 'Excel XML 数据行数与单元格行号不一致'
    case 'COLUMN_ORDER':
      return 'Excel XML 列数或顺序无效'
    case 'WORKSHEET_TARGET':
      return 'Excel 工作表关系指向无法校验的部件'
    case 'PART_SIZE':
      return `Excel 部件解压后体积超过上限 ${policy.maxUnzipBytes} 字节，疑似压缩炸弹`
    case 'UNZIP_SIZE':
      return `工作簿解压后总体积超过上限 ${policy.maxUnzipBytes} 字节，疑似压缩炸弹`
    case 'SHEETS':
      return `Excel 工作表数量超过上限 ${policy.maxSheets} 张`
    case 'WORKBOOK_CELLS':
      return `Excel 工作簿累计单元格预算超过上限 ${policy.maxCells} 个`
    case 'COLUMNS':
      return `表格列数 ${error.column} 超过上限 ${policy.maxColumns} 列`
    case 'ROWS':
      return `表格数据行数 ${error.row! - 1} 超过上限 ${1_048_575} 行`
    case 'CELLS':
      return `表格单元格总数超过上限 ${policy.maxCells} 个`
    case undefined:
      return undefined
  }
}
